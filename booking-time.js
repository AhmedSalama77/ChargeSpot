export const QUARTER = 15 * 60 * 1000;
export const CHECK_IN_GRACE = 5 * 60 * 1000;
export const DURATIONS = [15, 30, 60];
const ZONE = "Asia/Riyadh";
const RIYADH_OFFSET = 3 * 60 * 60 * 1000;

export function dayKey(ms = Date.now()) {
    return new Date(ms + RIYADH_OFFSET).toISOString().slice(0, 10);
}

export function dayStartSlot(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return NaN;
    const ms = Date.parse(day + "T00:00:00+03:00");
    return Number.isFinite(ms) && dayKey(ms) === day ? ms / QUARTER : NaN;
}

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hour: "2-digit", minute: "2-digit" });
const calendar = new Intl.DateTimeFormat("en-GB", {
    timeZone: ZONE, weekday: "short", day: "numeric", month: "short", year: "numeric"
});

export function windowLabel(start, end) {
    return calendar.format(start) + " · " + clock.format(start) + "–" + clock.format(end);
}

export function slotLabel(slot, length) {
    return clock.format(slot * QUARTER) + "–" + clock.format((slot + length) * QUARTER);
}

export function lockId(chargerId, slot) {
    return chargerId + ":" + slot;
}

export function quarters(slot, length) {
    return Array.from({ length }, (_, index) => slot + index);
}

export function slotsFor(day, duration, locks, chargerId, reservationId, now = Date.now()) {
    const first = dayStartSlot(day);
    if (!Number.isFinite(first) || !DURATIONS.includes(duration)) return [];
    const length = duration / 15;
    const blocked = new Set(locks.filter(lock =>
        lock.chargerId === chargerId && lock.reservationId !== reservationId && lock.expiresMs > now
    ).map(lock => lock.slot));
    return quarters(first, 97 - length).map(slot => ({
        slot,
        available: slot * QUARTER > now && quarters(slot, length).every(part => !blocked.has(part))
    }));
}

export function reservationWindow(record) {
    if (Number.isInteger(record.slot)) {
        return [record.slot * QUARTER, (record.slot + record.length) * QUARTER];
    }
    return [Date.parse(record.startTime), Date.parse(record.endTime)];
}

export function chargerStatus(charger) {
    return charger.archived ? "Out of Service" : charger.status === "Reserved" ? "Available" : charger.status || "Available";
}

export function bookingState(record, now = Date.now()) {
    const [start, end] = reservationWindow(record);
    if (record.status === "Charging") return now >= end ? "Completed" : "Charging";
    if (record.status === "Reserved") return now >= start + CHECK_IN_GRACE ? "No-show" : "Reserved";
    if (record.status === "Active") {
        if (now >= end) return "Expired";
        return now >= start ? "Charging" : "Reserved";
    }
    return record.status;
}

export function receipt(record) {
    if (record.status === "Completed" && record.finalCost != null) {
        return { cost: Number(record.finalCost) || 0, energy: null };
    }
    const [start, end] = reservationWindow(record);
    const began = record.checkedInAt?.toMillis?.() ?? start;
    const finished = Math.min(record.endedAt?.toMillis?.() ?? end, end);
    const energy = Math.max(0, finished - began) / 3600000 * (Number(record.powerKw) || 0);
    return { energy, cost: Math.round(energy * (Number(record.pricePerKwh) || 0) * 100) / 100 };
}
