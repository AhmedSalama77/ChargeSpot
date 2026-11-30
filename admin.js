import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js";
import {
    collection, doc, query, where, onSnapshot, addDoc, updateDoc, runTransaction
} from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";
import { auth, db, account, page, node, button, message, BookingError } from "./firebase.js";
import { bookings } from "./bookings.js";
import { dayKey, dayStartSlot, QUARTER, bookingState, reservationWindow, receipt, chargerStatus } from "./booking-time.js";

const $ = id => document.getElementById(id);
const stationRef = collection(db, "stations");
const DAY = 24 * 60 * 60 * 1000;
let stations;
let drivers;
let records;
let subscriptions = [];
let stationEditId;
let chargerEdit;
let reportRows = [];
let reportDays = [];
let currentQuarter;
const activeSlots = new Map();
const slotListeners = new Map();

$("view-map").href = page("index.html?view=map");
$("logout-btn").onclick = async () => {
    try { await signOut(auth); } catch (error) { showError(error, "Could not log out."); }
};

onAuthStateChanged(auth, async user => {
    subscriptions.forEach(stop => stop());
    subscriptions = [];
    clearSlotListeners();
    $("admin-layout").hidden = true;
    $("admin-gate").hidden = false;
    if (!user) {
        location.replace(page("index.html"));
        return;
    }
    try {
        const credentials = await account(user);
        if (auth.currentUser?.uid !== user.uid) return;
        if (!credentials.admin) {
            location.replace(page("index.html?view=map"));
            return;
        }
        $("admin-email").textContent = user.email;
        $("admin-gate").hidden = true;
        $("admin-layout").hidden = false;
        $("admin-status").textContent = "Loading dashboard…";
        subscribe();
    } catch (error) {
        $("admin-gate").textContent = message(error, "Could not verify administrator access.");
    }
});

function subscribe() {
    stations = drivers = records = null;
    subscriptions.push(
        onSnapshot(stationRef, snap => {
            stations = snap.docs.map(item => ({ ...item.data(), id: item.id }));
            updateSlotListeners();
            renderStations();
            renderDashboard();
        }, error => showError(error, "Could not load stations.")),
        onSnapshot(collection(db, "users"), snap => {
            drivers = snap.docs.map(item => ({ ...item.data(), id: item.id }));
            renderUsers();
            renderDashboard();
        }, error => showError(error, "Could not load users.")),
        onSnapshot(bookings, snap => {
            records = snap.docs.map(item => ({ ...item.data(), id: item.id }));
            renderDashboard();
        }, error => showError(error, "Could not load reservations."))
    );
}

function showError(error, fallback) {
    $("admin-status").textContent = message(error, fallback);
}

function clearSlotListeners() {
    slotListeners.forEach(stop => stop());
    slotListeners.clear();
    activeSlots.clear();
    currentQuarter = null;
}

function updateSlotListeners() {
    const slot = Math.floor(Date.now() / QUARTER);
    if (slot !== currentQuarter) {
        clearSlotListeners();
        currentQuarter = slot;
    }
    const activeIds = new Set((stations || []).filter(station => !station.archived).map(station => station.id));
    for (const [id, stop] of slotListeners) {
        if (activeIds.has(id)) continue;
        stop();
        slotListeners.delete(id);
        activeSlots.delete(id);
    }
    for (const id of activeIds) {
        if (slotListeners.has(id)) continue;
        const ref = query(collection(db, "stations", id, "slots"), where("slot", "==", slot));
        slotListeners.set(id, onSnapshot(ref, snap => {
            activeSlots.set(id, snap.docs.map(item => item.data()));
            renderOccupancy();
        }, error => showError(error, "Could not load charger occupancy.")));
    }
}

function renderOccupancy(now = Date.now()) {
    if (!stations) return;
    let occupied = 0;
    let operating = 0;
    let pending = false;
    for (const station of stations.filter(item => !item.archived)) {
        const slots = activeSlots.get(station.id);
        if (!slots) pending = true;
        for (const port of station.chargers || []) {
            if (chargerStatus(port) === "Out of Service") continue;
            operating++;
            if (chargerStatus(port) === "Occupied" || slots?.some(slot =>
                slot.charging && slot.chargerId === port.chargerId && slot.expiresMs > now
                && (slot.legacyStartMs == null || slot.legacyStartMs <= now)
            )) occupied++;
        }
    }
    $("occupancy-display").textContent = pending ? "—" : occupied + " / " + operating;
}

function completedAt(record) {
    if (bookingState(record) !== "Completed") return NaN;
    const [, end] = reservationWindow(record);
    return record.endedAt?.toMillis?.() ?? (Date.parse(record.actualEndTime || "") || end);
}

function historicCount(station, legacyRecords) {
    return Math.max(Number(station.sessions) || 0, Number(station.sessionCount) || 0, legacyRecords);
}

function renderDashboard() {
    if (stations) $("total-stations-display").textContent = stations.filter(station => !station.archived).length;
    if (drivers) $("total-users-display").textContent = drivers.filter(driver => driver.role === "driver").length;
    if (!stations || !drivers || !records) return;
    if ($("admin-status").textContent === "Loading dashboard…") $("admin-status").textContent = "";
    const now = Date.now();
    const today = dayStartSlot(dayKey(now)) * QUARTER;
    const finished = records.filter(record => Number.isFinite(completedAt(record)));
    const todayRecords = finished.filter(record => completedAt(record) >= today && completedAt(record) < today + DAY);
    $("today-sessions-display").textContent = todayRecords.length;
    $("today-revenue-display").textContent = todayRecords.reduce((sum, record) => sum + receipt(record).cost, 0).toFixed(2) + " SAR";
    const ids = new Set(stations.map(station => station.id));
    const baselines = stations.reduce((sum, station) => sum + historicCount(station, finished.filter(record =>
        record.stationId === station.id && !Number.isInteger(record.slot)).length), 0);
    const detailed = finished.filter(record => Number.isInteger(record.slot) || !ids.has(record.stationId)).length;
    $("total-sessions-display").textContent = baselines + detailed;
    renderOccupancy(now);
    renderReport(today, now);
}

function reportCell(value) { return node("td", value); }

function renderReport(today, now) {
    const period = $("report-period").value;
    const start = period === "week" ? today - 6 * DAY
        : period === "month" ? dayStartSlot(dayKey(today).slice(0, 7) + "-01") * QUARTER : today;
    const days = Math.round((today - start) / DAY) + 1;
    $("report-range").textContent = dayKey(start) + " to " + dayKey(today);
    reportDays = Array.from({ length: days }, (_, index) => ({
        date: dayKey(start + index * DAY), bookings: 0, cancelled: 0, missed: 0, completed: 0, revenue: 0
    }));
    const byDay = new Map(reportDays.map(row => [row.date, row]));
    const byStation = new Map(stations.map(station => [station.id, {
        name: station.name, ports: (station.chargers || []).filter(port => !port.archived).length,
        sessions: 0, minutes: 0, revenue: 0
    }]));
    for (const record of records) {
        const [bookedStart, bookedEnd] = reservationWindow(record);
        if (!Number.isFinite(bookedStart) || !Number.isFinite(bookedEnd)) continue;
        const bookedDay = byDay.get(dayKey(record.createdAt?.toMillis?.() ?? bookedStart));
        const state = bookingState(record, now);
        if (bookedDay && !record.previousId) bookedDay.bookings++;
        const cancelled = state === "Cancelled" && !record.replacementId;
        const missed = state === "No-show" || state === "Expired";
        const eventDate = record.endedAt?.toMillis?.() || Date.parse(record.actualEndTime || "") || bookedStart;
        if (cancelled) {
            const row = byDay.get(dayKey(eventDate));
            if (row) row.cancelled++;
        }
        if (missed) {
            const row = byDay.get(dayKey(bookedStart));
            if (row) row.missed++;
        }
        const finished = completedAt(record);
        const finishDay = Number.isFinite(finished) ? byDay.get(dayKey(finished)) : null;
        const cost = finishDay ? receipt(record).cost : 0;
        if (finishDay) {
            finishDay.completed++;
            finishDay.revenue += cost;
        }
        if (!finishDay && state !== "Charging" && state !== "Completed") continue;
        const began = record.checkedInAt?.toMillis?.() ?? bookedStart;
        const end = Number.isFinite(finished) ? Math.min(bookedEnd, finished) : Math.min(bookedEnd, now);
        const minutes = Math.max(0, Math.min(end, now) - Math.max(start, began)) / 60000;
        if (!finishDay && !minutes) continue;
        if (!byStation.has(record.stationId)) byStation.set(record.stationId, {
            name: record.stationName || record.stationId || "Historical station", ports: 0, sessions: 0, minutes: 0, revenue: 0
        });
        const station = byStation.get(record.stationId);
        station.minutes += minutes;
        station.revenue += cost;
        if (finishDay) station.sessions++;
    }
    const body = $("trend-report");
    const trendRows = reportDays.map(row => {
        const tr = node("tr");
        tr.append(...[row.date, row.bookings, row.cancelled, row.missed, row.completed, row.revenue.toFixed(2)].map(reportCell));
        return tr;
    });
    body.replaceChildren(...trendRows);

    reportRows = [...byStation.values()].sort((a, b) => b.sessions - a.sessions || String(a.name).localeCompare(String(b.name)));
    const tableRows = reportRows.map(row => {
        const capacity = row.ports * (now - start) / 60000;
        row.utilization = capacity > 0 ? row.minutes / capacity * 100 : null;
        const tr = node("tr");
        const util = node("td", row.utilization == null ? "—" : row.utilization.toFixed(1) + "%");
        if (row.utilization != null) {
            const meter = node("meter");
            meter.min = 0;
            meter.max = 100;
            meter.value = Math.min(row.utilization, 100);
            meter.setAttribute("aria-label", "Station utilization");
            util.append(meter);
        }
        tr.append(reportCell(row.name), reportCell(row.sessions), reportCell(row.minutes.toFixed(1)), util, reportCell(row.revenue.toFixed(2)));
        return tr;
    });
    $("station-report").replaceChildren(...tableRows);
    $("download-report").disabled = false;
}

$("report-period").onchange = renderDashboard;
$("download-report").onclick = () => {
    function field(value) {
        let text = String(value ?? "");
        if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
        return '"' + text.replaceAll('"', '""') + '"';
    }
    const rows = [
        ["Day (Riyadh)", "Bookings", "Cancelled", "No-shows", "Completed", "Revenue (SAR)"],
        ...reportDays.map(row => [row.date, row.bookings, row.cancelled, row.missed, row.completed, row.revenue.toFixed(2)]),
        [],
        ["Station", "Completed sessions", "Charging minutes", "Utilization (%)", "Revenue (SAR)"],
        ...reportRows.map(row => [row.name, row.sessions, row.minutes.toFixed(1), row.utilization?.toFixed(1), row.revenue.toFixed(2)])
    ];
    const csv = rows.map(row => row.map(field).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = node("a");
    link.href = url;
    link.download = "chargespot-" + $("report-period").value + "-" + dayKey() + ".csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
};

function renderStations() {
    const list = $("station-list");
    list.replaceChildren();
    if (!stations.length) list.append(node("p", "No stations yet.", "muted"));
    for (const station of stations) {
        const card = node("article", null, "item");
        const header = node("div", null, "section-heading");
        header.append(node("h3", station.name), node("span", station.archived ? "Archived" : "Active", "status-chip"));
        const actions = node("div", null, "actions");
        actions.append(button("Edit Station", () => openStation(station), "secondary"),
            button(station.archived ? "Restore Station" : "Archive Station", controlAction(
                () => updateDoc(doc(stationRef, station.id), { archived: !station.archived }),
                station.archived ? "Station restored." : "Station archived."
            ), "secondary"));
        if (!station.archived) actions.append(button("Add Charger", () => openCharger(station)));
        card.append(header, node("p", station.latitude + ", " + station.longitude, "muted"), actions);
        for (const port of station.chargers || []) {
            const row = node("div", null, "admin-port");
            const actions = node("div", null, "actions");
            actions.append(button("Edit Charger", () => openCharger(station, port), "secondary"),
                button(port.archived ? "Restore Charger" : "Archive Charger", controlAction(
                    () => writeCharger(station.id, port.chargerId, { archived: !port.archived }),
                    port.archived ? "Charger restored." : "Charger archived."
                ), "secondary"));
            row.append(node("strong", port.chargerId),
                node("p", [port.connector, port.type, port.pricePerKwh + " SAR/kWh", port.archived ? "Archived" : chargerStatus(port)].join(" · ")),
                actions);
            card.append(row);
        }
        list.append(card);
    }
}

function renderUsers() {
    const list = $("user-list");
    list.replaceChildren();
    if (!drivers.length) list.append(node("p", "No user profiles yet.", "muted"));
    for (const driver of drivers) {
        const card = node("article", null, "item");
        card.append(node("h3", driver.email || driver.id),
            node("p", [driver.role, driver.disabled ? "Suspended" : "Active", driver.connectorType].filter(Boolean).join(" · "), "muted"));
        if (driver.role !== "driver" || driver.id === auth.currentUser?.uid) {
            list.append(card);
            continue;
        }
        card.append(button(driver.disabled ? "Restore Access" : "Suspend Access", controlAction(
            () => updateDoc(doc(db, "users", driver.id), { disabled: !driver.disabled }),
            driver.disabled ? "Driver access restored." : "Driver access suspended."
        ), "secondary"));
        list.append(card);
    }
}

function controlAction(work, success) {
    return async event => {
        const control = event.currentTarget;
        control.disabled = true;
        try {
            await work();
            $("admin-status").textContent = success;
        } catch (error) {
            showError(error, "Could not save this change.");
        } finally {
            control.disabled = false;
        }
    };
}

function wireDialog(form, work, success) {
    const dialog = form.closest("dialog");
    const close = form.querySelector("[data-close]");
    const save = form.querySelector("[type=submit]");
    const errorPanel = form.querySelector("[role=alert]");
    close.onclick = () => dialog.close();
    dialog.oncancel = event => { if (save.disabled) event.preventDefault(); };
    form.onsubmit = async event => {
        event.preventDefault();
        save.disabled = close.disabled = true;
        errorPanel.textContent = "";
        try {
            await work();
            dialog.close();
            $("admin-status").textContent = success;
        } catch (error) {
            errorPanel.textContent = message(error, "Could not save these changes.");
        } finally {
            save.disabled = close.disabled = false;
        }
    };
}

function openStation(station) {
    stationEditId = station?.id;
    $("station-form-title").textContent = station ? "Edit Station" : "Add Station";
    $("station-name").value = station?.name || "";
    $("station-latitude").value = station?.latitude ?? "";
    $("station-longitude").value = station?.longitude ?? "";
    $("station-form").querySelector("[role=alert]").textContent = "";
    $("station-dialog").showModal();
}

$("add-station-btn").onclick = () => openStation();
wireDialog($("station-form"), async () => {
    const name = $("station-name").value.trim();
    if (!name) throw new BookingError("Enter a station name.");
    const data = { name, latitude: Number($("station-latitude").value), longitude: Number($("station-longitude").value) };
    if (stationEditId) await updateDoc(doc(stationRef, stationEditId), data);
    else await addDoc(stationRef, { ...data, chargers: [], archived: false });
}, "Station saved.");

function openCharger(station, port) {
    chargerEdit = { stationId: station.id, id: port?.chargerId };
    $("charger-form-title").textContent = port ? "Edit Charger" : "Add Charger";
    $("charger-station").textContent = station.name;
    $("charger-id").value = port?.chargerId || "";
    $("charger-id").disabled = Boolean(port);
    $("charger-connector").value = port?.connector || "Type 2";
    $("charger-type").value = port?.type?.includes("DC") ? "DC" : "AC";
    $("charger-price").value = port?.pricePerKwh ?? "";
    $("charger-status").value = port?.status === "Occupied" || port?.status === "Out of Service" ? port.status : "Available";
    $("charger-form").querySelector("[role=alert]").textContent = "";
    $("charger-dialog").showModal();
}

async function writeCharger(stationId, id, updates) {
    const ref = doc(stationRef, stationId);
    await runTransaction(db, async tx => {
        const station = (await tx.get(ref)).data();
        if (!station) throw new BookingError("This station no longer exists.");
        const ports = [...(station.chargers || [])];
        if (id) {
            const index = ports.findIndex(port => port.chargerId === id);
            if (index === -1) throw new BookingError("This charger no longer exists.");
            ports[index] = { ...ports[index], ...updates };
            delete ports[index].reservedBy;
        } else {
            if (station.archived) throw new BookingError("Restore the station before adding a charger.");
            if (ports.some(port => port.chargerId === updates.chargerId)) throw new BookingError("This charger ID already exists at the station.");
            ports.push(updates);
        }
        tx.update(ref, { chargers: ports });
    });
}

wireDialog($("charger-form"), async () => {
    const updates = {
        chargerId: $("charger-id").value.trim(), connector: $("charger-connector").value,
        type: $("charger-type").value, status: $("charger-status").value,
        pricePerKwh: Number($("charger-price").value)
    };
    await writeCharger(chargerEdit.stationId, chargerEdit.id, updates);
}, "Charger saved.");

setInterval(() => {
    if ($("admin-layout").hidden) return;
    updateSlotListeners();
    renderDashboard();
}, 15000);
