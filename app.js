import {
    createUserWithEmailAndPassword, signInWithEmailAndPassword, onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js";
import {
    collection, doc, onSnapshot, query, where, getDocFromServer, setDoc, updateDoc
} from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";
import { auth, db, account, page, node, button, message } from "./firebase.js";
import {
    QUARTER, dayKey, dayStartSlot, slotsFor, slotLabel, reservationWindow,
    windowLabel, bookingState, chargerStatus, receipt
} from "./booking-time.js";
import { book, bookings, changeBooking, daySchedule } from "./bookings.js";

const $ = id => document.getElementById(id);
const connectors = ["Type 2", "CCS2", "CHAdeMO", "Type 1", "NACS"];
for (const connector of connectors) {
    for (const id of ["signup-connector", "profile-connector", "filter-connector"]) {
        $(id).add(new Option(connector, connector));
    }
}

let signup = null;
let currentUser;
let userProfile;
let stations = new Map();
let records = [];
let map;
let markers;
let userMarker;
let locationPoint;
let authNotice = "";
let bookingReady = false;
let stationStop;
let userStop;
let readyStop;
let currentQuarter;
const liveLocks = new Map();
const liveListeners = new Map();
const pendingActions = new Set();
const stationMarkers = new Map();

function profileInputs(prefix) {
    return {
        plateNumber: $(prefix + "-plate").value.trim(),
        connectorType: $(prefix + "-connector").value,
        batteryCapacity: Number($(prefix + "-battery").value),
        paymentMethod: $(prefix + "-payment").checked ? "Demo payment" : null
    };
}

function showProfile() {
    $("profile-email").textContent = currentUser.email;
    $("profile-plate").value = userProfile.plateNumber || "";
    $("profile-connector").value = connectors.includes(userProfile.connectorType) ? userProfile.connectorType : "Type 2";
    $("profile-battery").value = Number(userProfile.batteryCapacity) || "";
    $("profile-payment").checked = Boolean(userProfile.paymentMethod);
}

$("show-signup").onclick = () => {
    $("login-form").hidden = true;
    $("signup-form").hidden = false;
    $("auth-status").textContent = "";
};
$("show-login").onclick = () => {
    $("login-form").hidden = false;
    $("signup-form").hidden = true;
    $("auth-status").textContent = "";
};

$("login-form").onsubmit = async event => {
    event.preventDefault();
    const submit = event.submitter;
    submit.disabled = true;
    $("auth-status").textContent = "Signing in…";
    try {
        await signInWithEmailAndPassword(auth, $("login-email").value.trim(), $("login-password").value);
    } catch (error) {
        $("auth-status").textContent = message(error, "Login failed. Check your email and password.");
    } finally {
        submit.disabled = false;
        $("login-password").value = "";
    }
};

$("signup-form").onsubmit = async event => {
    event.preventDefault();
    const submit = event.submitter;
    submit.disabled = true;
    signup = profileInputs("signup");
    $("auth-status").textContent = "Creating your account…";
    try {
        await createUserWithEmailAndPassword(auth, $("signup-email").value.trim(), $("signup-password").value);
    } catch (error) {
        signup = null;
        $("auth-status").textContent = message(error, "Account creation failed. Use a valid email and a password of at least six characters.");
    } finally {
        submit.disabled = false;
        $("signup-password").value = "";
    }
};

function unsubscribe() {
    stationStop?.();
    userStop?.();
    readyStop?.();
    liveListeners.forEach(stop => stop());
    liveListeners.clear();
    liveLocks.clear();
    stations.clear();
    records = [];
    currentQuarter = null;
    bookingReady = false;
    currentUser = null;
    locationPoint = null;
    userMarker?.remove();
    userMarker = null;
    $("filter-name").value = "";
    $("filter-distance").value = "";
    $("filter-distance").disabled = true;
    $("profile-status").textContent = "";
    pendingActions.clear();
    if ($("reservation-modal").open) $("reservation-modal").close();
}

onAuthStateChanged(auth, async user => {
    unsubscribe();
    $("driver-screen").hidden = true;
    $("login-screen").hidden = false;
    if (!user) {
        $("login-form").hidden = false;
        $("signup-form").hidden = true;
        $("auth-status").textContent = authNotice;
        authNotice = "";
        return;
    }
    try {
        const credentials = await account(user);
        let data = credentials.data;
        if (!data) {
            data = {
                email: user.email, role: "driver",
                ...(signup || { plateNumber: "", connectorType: "Type 2", batteryCapacity: 0, paymentMethod: null })
            };
            try {
                await setDoc(doc(db, "users", user.uid), data);
            } catch (error) {
                const existing = (await account(user)).data;
                if (!existing) throw error;
                data = existing;
            }
        }
        signup = null;
        if (auth.currentUser?.uid !== user.uid) return;
        if (data.disabled && !credentials.admin) {
            authNotice = "This account has been suspended.";
            await signOut(auth);
            return;
        }
        if (credentials.admin && new URLSearchParams(location.search).get("view") !== "map") {
            location.replace(page("admin.html"));
            return;
        }
        currentUser = user;
        userProfile = data;
        $("dashboard-link").hidden = !credentials.admin;
        $("dashboard-link").href = page("admin.html");
        $("login-screen").hidden = true;
        $("driver-screen").hidden = false;
        $("auth-status").textContent = "";
        $("app-status").textContent = "Loading stations…";
        $("booking-feedback").textContent = "";
        showProfile();
        initMap();
        subscribe();
    } catch (error) {
        authNotice = message(error, "Could not load your account. Try signing in again.");
        await signOut(auth);
    }
});

$("logout-btn-public").onclick = async () => {
    try { await signOut(auth); } catch (error) {
        $("app-status").textContent = message(error, "Could not log out.");
    }
};
$("profile-form").onsubmit = async event => {
    event.preventDefault();
    const submit = event.submitter;
    submit.disabled = true;
    try {
        const updates = profileInputs("profile");
        await updateDoc(doc(db, "users", currentUser.uid), updates);
        userProfile = { ...userProfile, ...updates };
        $("profile-status").textContent = "Profile saved.";
    } catch (error) {
        $("profile-status").textContent = message(error, "Could not save your profile.");
    } finally {
        submit.disabled = false;
    }
};

function subscribe() {
    stationStop = onSnapshot(collection(db, "stations"), snapshot => {
        stations = new Map(snapshot.docs.map(item => [item.id, { id: item.id, ...item.data() }]));
        updateLiveListeners();
        renderStations();
        renderBookings();
    }, error => {
        $("app-status").textContent = message(error, "Could not load charging stations.");
    });
    userStop = onSnapshot(query(bookings, where("driverId", "==", currentUser.uid)), snapshot => {
        records = snapshot.docs.map(item => ({ ...item.data(), id: item.id }));
        renderBookings();
    }, error => {
        $("booking-feedback").textContent = message(error, "Could not load your bookings.");
    });
    readyStop = onSnapshot(doc(db, "metadata", "booking"), snap => {
        bookingReady = snap.data()?.lockVersion === 1;
        renderStations();
    }, error => {
        bookingReady = false;
        $("app-status").textContent = message(error, "Could not confirm booking availability.");
    });
}

function updateLiveListeners() {
    const slot = Math.floor(Date.now() / QUARTER);
    if (slot !== currentQuarter) {
        liveListeners.forEach(stop => stop());
        liveListeners.clear();
        liveLocks.clear();
        currentQuarter = slot;
    }
    for (const [id, stop] of liveListeners) {
        if (!stations.has(id) || stations.get(id).archived) {
            stop();
            liveListeners.delete(id);
            liveLocks.delete(id);
        }
    }
    for (const [id, station] of stations) {
        if (station.archived || liveListeners.has(id)) continue;
        const ref = query(collection(db, "stations", id, "slots"), where("slot", "==", slot));
        const stop = onSnapshot(ref, snapshot => {
            liveLocks.set(id, snapshot.docs.map(item => item.data()));
            renderStations();
        }, error => console.error("Could not read current charger availability", error));
        liveListeners.set(id, stop);
    }
}

function initMap() {
    if (map) {
        requestAnimationFrame(() => map.invalidateSize());
        return;
    }
    if (!globalThis.L) {
        $("map").hidden = true;
        return;
    }
    map = L.map("map").setView([24.7136, 46.6753], 11);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19, attribution: "&copy; OpenStreetMap contributors"
    }).addTo(map);
    markers = L.layerGroup().addTo(map);
}

function portState(station, port, now) {
    const physical = chargerStatus(port);
    if (physical !== "Available") return physical;
    const lock = liveLocks.get(station.id)?.find(item => item.chargerId === port.chargerId && item.expiresMs > now
        && (item.legacyStartMs == null || item.legacyStartMs <= now));
    return lock ? (lock.charging ? "Occupied" : "Reserved") : (liveLocks.has(station.id) ? "Available" : "Checking");
}

function point(station) {
    if (station.latitude == null || station.longitude == null) return null;
    const lat = Number(station.latitude);
    const lng = Number(station.longitude);
    return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lat, lng] : null;
}

function distanceTo(coords) {
    if (!coords || !locationPoint) return Infinity;
    const [lat, lon] = locationPoint;
    const rad = Math.PI / 180;
    const a = Math.sin((coords[0] - lat) * rad / 2) ** 2
        + Math.cos(lat * rad) * Math.cos(coords[0] * rad) * Math.sin((coords[1] - lon) * rad / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, a)));
}

function matchingStations() {
    const name = $("filter-name").value.trim().toLowerCase();
    const filters = ["connector", "status", "price", "distance"].map(name => $("filter-" + name).value);
    const [connector, status, price, distance] = filters;
    const now = Date.now();
    return [...stations.values()].filter(station => !station.archived
        && (!name || String(station.name ?? "").toLowerCase().includes(name))).flatMap(station => {
        const km = distanceTo(point(station));
        const ports = (station.chargers || []).filter(port => !port.archived
            && (!connector || port.connector === connector)
            && (!status || portState(station, port, now) === status)
            && (!price || Number(port.pricePerKwh) <= Number(price)));
        if ((distance && km > Number(distance)) || ((connector || status || price) && !ports.length)) return [];
        return [{ station, ports, km }];
    }).sort((a, b) => a.km - b.km || String(a.station.name).localeCompare(String(b.station.name)));
}

function stationCard(station, ports, km) {
    const card = node("article", null, "item");
    card.append(node("h3", station.name || "Charging station"));
    if (Number.isFinite(km)) card.append(node("p", km.toFixed(1) + " km away", "muted"));
    for (const port of ports) {
        const state = portState(station, port, Date.now());
        const row = node("div", null, "port-row");
        row.append(node("span", [port.chargerId, port.connector, port.type, port.pricePerKwh + " SAR/kWh"].join(" · ")),
            node("span", state, "status-chip"));
        card.append(row);
    }
    if (!ports.length) card.append(node("p", "No chargers listed.", "muted"));
    if (ports.some(port => chargerStatus(port) !== "Out of Service")) {
        card.append(button("Reserve a Slot", () => openBooking(station, ports)));
    }
    return card;
}

function renderStations() {
    if (!currentUser) return;
    const list = $("station-list");
    const matches = matchingStations();
    const openStation = [...stationMarkers.entries()].find(([, marker]) => marker.isPopupOpen())?.[0];
    list.replaceChildren();
    markers?.clearLayers();
    stationMarkers.clear();
    for (const { station, ports, km } of matches) {
        list.append(stationCard(station, ports, km));
        const coords = point(station);
        if (markers && coords) {
            const marker = L.marker(coords).bindPopup(stationCard(station, ports, km), { minWidth: 235 }).addTo(markers);
            stationMarkers.set(station.id, marker);
        }
    }
    if (openStation) stationMarkers.get(openStation)?.openPopup();
    if (!matches.length) list.append(node("p", "No stations match your filters.", "muted"));
    if ($("app-status").textContent === "Loading stations…") $("app-status").textContent = "";
    return matches;
}

function applyStationFilters() {
    const matches = renderStations();
    if (!map || !matches?.length) return;
    const locations = matches.map(({ station }) => point(station)).filter(Boolean);
    if (locations.length) map.fitBounds(locations, { padding: [24, 24], maxZoom: 15 });
}

$("filter-name").oninput = applyStationFilters;
for (const name of ["connector", "status", "price", "distance"]) {
    $("filter-" + name).onchange = () => {
        if ($("filter-name").value.trim()) applyStationFilters();
        else renderStations();
    };
}
$("find-nearest-btn").onclick = () => {
    const locate = $("find-nearest-btn");
    if (!navigator.geolocation) {
        $("app-status").textContent = "Location is unavailable in this browser.";
        return;
    }
    locate.disabled = true;
    $("app-status").textContent = "Finding your location…";
    navigator.geolocation.getCurrentPosition(({ coords }) => {
        if (!currentUser) { locate.disabled = false; return; }
        locationPoint = [coords.latitude, coords.longitude];
        $("filter-distance").disabled = false;
        const closest = matchingStations().find(({ km }) => Number.isFinite(km));
        renderStations();
        if (closest) {
            if (map) {
                userMarker?.remove();
                userMarker = L.circleMarker(locationPoint, { color: "#2563eb", radius: 7 }).addTo(map);
                map.setView(point(closest.station), 15);
                stationMarkers.get(closest.station.id)?.openPopup();
            }
            $("app-status").textContent = "Nearest match: " + closest.station.name + " · " + closest.km.toFixed(1) + " km away.";
        } else {
            $("app-status").textContent = "No nearby stations match your filters.";
        }
        locate.disabled = false;
    }, () => {
        $("app-status").textContent = "Could not get your location. Check your browser’s location permission.";
        locate.disabled = false;
    }, { timeout: 10000 });
};

const modal = $("reservation-modal");
const reserveForm = $("reservation-form");
const chargerSelect = $("charger-select");
const reserveDay = $("reserve-day");
const reserveDuration = $("reserve-duration");
const reserveTime = $("reserve-time");
let selection;
let stopDaySchedule;
let dayLocks = null;
let saving = false;
let remainingSlots = [];

function openBooking(station, ports, original) {
    if (!bookingReady) {
        $("app-status").textContent = "Bookings are unavailable until Firestore booking setup is complete.";
        return;
    }
    selection = { stationId: station.id, original };
    $("reservation-heading").textContent = original ? "Reschedule booking" : "Reserve a charger";
    $("reservation-station").textContent = station.name;
    $("confirm-reservation").textContent = original ? "Save New Time" : "Book Slot";
    $("reservation-error").textContent = "";
    chargerSelect.replaceChildren();
    for (const port of ports.filter(port => chargerStatus(port) !== "Out of Service")) {
        chargerSelect.add(new Option(port.chargerId + " · " + port.connector + " · " + port.pricePerKwh + " SAR/kWh", port.chargerId));
    }
    const originalStart = original ? reservationWindow(original)[0] : null;
    reserveDay.min = dayKey();
    reserveDay.value = originalStart ? dayKey(originalStart) : dayKey();
    reserveDuration.value = original?.length ? String(original.length * 15) : "";
    chargerSelect.disabled = Boolean(original);
    modal.showModal();
    followDay();
}

function resetDay() {
    stopDaySchedule?.();
    stopDaySchedule = null;
    dayLocks = null;
}

function followDay() {
    resetDay();
    renderTimes();
    if (!selection || !reserveDay.validity.valid || !Number.isFinite(dayStartSlot(reserveDay.value))) return;
    const requestedDay = reserveDay.value;
    stopDaySchedule = onSnapshot(daySchedule(selection.stationId, requestedDay), { includeMetadataChanges: true }, snapshot => {
        if (!selection || requestedDay !== reserveDay.value) return;
        dayLocks = snapshot.metadata.fromCache ? null : snapshot.docs.map(item => item.data());
        renderTimes();
    }, error => {
        if (!selection || requestedDay !== reserveDay.value) return;
        $("reservation-error").textContent = message(error, "Could not load the charger’s schedule.");
    });
}

function renderTimes() {
    const old = reserveTime.value;
    reserveTime.replaceChildren(new Option("Choose a start time", ""));
    let hint = "Choose a day and duration to see start times.";
    remainingSlots = [];
    if (selection && chargerSelect.value && reserveDay.validity.valid && reserveDuration.value) {
        hint = "Checking availability…";
        if (dayLocks) {
            const length = Number(reserveDuration.value) / 15;
            remainingSlots = slotsFor(reserveDay.value, Number(reserveDuration.value), dayLocks,
                chargerSelect.value, selection.original?.id).filter(({ slot }) => slot * QUARTER > Date.now());
            for (const { slot, available } of remainingSlots) {
                const option = new Option(slotLabel(slot, length) + (available ? "" : " · Booked"), slot);
                option.disabled = !available;
                reserveTime.add(option);
            }
            const open = remainingSlots.filter(slot => slot.available).length;
            hint = open ? open + (open === 1 ? " start time available." : " start times available.")
                : "No available start times. Choose another day, charger or duration.";
        }
    }
    if (remainingSlots.some(slot => slot.available && String(slot.slot) === old)) reserveTime.value = old;
    $("reservation-note").textContent = hint;
    updateReserveControls();
}

function updateReserveControls() {
    const haveTime = remainingSlots.some(slot => slot.available);
    chargerSelect.disabled = saving || Boolean(selection?.original);
    reserveDay.disabled = reserveDuration.disabled = $("close-reservation").disabled = saving;
    reserveTime.disabled = saving || !haveTime;
    $("confirm-reservation").disabled = saving || !reserveTime.value || !chargerSelect.value;
}

reserveDay.onchange = followDay;
reserveDuration.onchange = chargerSelect.onchange = () => {
    reserveTime.value = "";
    $("reservation-error").textContent = "";
    renderTimes();
};
reserveTime.onchange = updateReserveControls;
$("close-reservation").onclick = () => modal.close();
modal.oncancel = event => { if (saving) event.preventDefault(); };
modal.onclose = () => {
    resetDay();
    selection = null;
};
reserveForm.onsubmit = async event => {
    event.preventDefault();
    if (saving || !selection || reserveTime.disabled || !reserveTime.value) return;
    const args = {
        user: currentUser, stationId: selection.stationId, chargerId: chargerSelect.value,
        slot: Number(reserveTime.value), length: Number(reserveDuration.value) / 15,
        previousId: selection.original?.id
    };
    saving = true;
    updateReserveControls();
    $("reservation-error").textContent = "";
    try {
        const id = await book(args);
        modal.close();
        const label = windowLabel(args.slot * QUARTER, (args.slot + args.length) * QUARTER);
        $("booking-feedback").textContent = (args.previousId ? "Rescheduled" : "Booking confirmed") + " · " + label + " · Ref " + id;
        location.hash = "my-bookings";
    } catch (error) {
        $("reservation-error").textContent = message(error, "Could not save the booking. Choose an available time and try again.");
        try {
            const snapshot = await getDocFromServer(doc(db, "stations", args.stationId));
            if (!snapshot.exists() || snapshot.data().archived) $("reservation-note").textContent = "This station is unavailable.";
        } catch (refreshError) { console.error(refreshError); }
        renderTimes();
    } finally {
        saving = false;
        updateReserveControls();
    }
};

function renderBookings() {
    if (!currentUser) return;
    const upcoming = $("booking-list");
    const history = $("booking-history");
    upcoming.replaceChildren();
    history.replaceChildren();
    const now = Date.now();
    const priority = record => {
        const state = bookingState(record, now);
        return state === "Charging" ? 0 : state === "Reserved" ? 1 : 2;
    };
    const sorted = [...records].sort((a, b) => {
        const aPriority = priority(a);
        const bPriority = priority(b);
        const difference = reservationWindow(a)[0] - reservationWindow(b)[0];
        return aPriority - bPriority || (aPriority === 2 ? -difference : difference);
    });
    for (const record of sorted) {
        const [start, end] = reservationWindow(record);
        const state = bookingState(record, now);
        const active = state === "Reserved" || state === "Charging";
        const station = stations.get(record.stationId);
        const charger = station?.chargers?.find(port => port.chargerId === record.chargerId);
        const card = node("article", null, "item");
        const heading = node("div", null, "section-heading");
        heading.append(node("h3", record.stationName || station?.name || "Charging station"),
            node("span", record.replacementId ? "Rescheduled" : state, "status-chip"));
        card.append(heading, node("p", Number.isFinite(start) && Number.isFinite(end) ? windowLabel(start, end) : "Time unavailable"),
            node("p", "Charger " + record.chargerId + " · Ref " + record.id, "muted"));
        const actions = node("div", null, "actions");
        const busy = pendingActions.has(record.id);
        const action = (label, value, style) => {
            const control = button(label, () => runAction(record.id, value), style);
            control.disabled = busy;
            actions.append(control);
        };
        if (state === "Reserved") {
            if (now >= start && record.status === "Reserved") action("Check In to Start", "check-in");
            if (now < start && station && !station.archived && charger && chargerStatus(charger) !== "Out of Service") {
                const reschedule = button("Reschedule", () => openBooking(station, [charger], record), "secondary");
                reschedule.disabled = busy;
                actions.append(reschedule);
            }
            action("Cancel Booking", "cancel", "secondary");
        }
        if (state === "Charging") action("Stop Charging", "stop", "danger");
        if (state === "Completed") {
            const { cost, energy } = receipt(record);
            const details = node("details", null, "receipt");
            details.append(node("summary", "View charging receipt"),
                node("p", "Estimated cost: " + cost.toFixed(2) + " SAR"),
                node("p", energy == null ? "Historical billing estimate" : "Estimated energy: " + energy.toFixed(2) + " kWh"),
                node("small", "Simulation · no payment collected", "muted"));
            card.append(details);
        }
        if (actions.childElementCount) card.append(actions);
        (active ? upcoming : history).append(card);
    }
    if (!upcoming.childElementCount) upcoming.append(node("p", "You have no upcoming or active bookings.", "muted"));
    if (!history.childElementCount) history.append(node("p", "Your completed, expired and cancelled bookings will appear here.", "muted"));
}

async function runAction(id, action) {
    if (pendingActions.has(id)) return;
    if (action === "cancel" && !confirm("Cancel this charging reservation?")) return;
    pendingActions.add(id);
    renderBookings();
    try {
        await changeBooking(id, currentUser, action);
        $("booking-feedback").textContent = {
            "check-in": "Checked in. Charging has started.",
            cancel: "Reservation cancelled. The charger time is available again.",
            stop: "Charging stopped. Your receipt is in Charging history."
        }[action];
    } catch (error) {
        $("booking-feedback").textContent = message(error, "Could not update this booking. Try again.");
    } finally {
        pendingActions.delete(id);
        renderBookings();
    }
}

setInterval(() => {
    if (!currentUser) return;
    updateLiveListeners();
    renderStations();
    if (!document.activeElement?.closest("#booking-list, #booking-history")
        && !$("booking-history").querySelector("details[open]")) renderBookings();
    if (modal.open && !saving) renderTimes();
}, 15000);
