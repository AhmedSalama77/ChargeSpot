import {
    collection, doc, runTransaction, query, where, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";
import { db, BookingError } from "./firebase.js";
import {
    QUARTER, CHECK_IN_GRACE, quarters, lockId, chargerStatus, bookingState,
    reservationWindow, dayStartSlot
} from "./booking-time.js";

export const bookings = collection(db, "reservations");

export function daySchedule(stationId, day) {
    const first = dayStartSlot(day);
    return query(collection(db, "stations", stationId, "slots"),
        where("slot", ">=", first), where("slot", "<", first + 96));
}

function slotRef(stationId, chargerId, slot) {
    return doc(db, "stations", stationId, "slots", lockId(chargerId, slot));
}

function reservationSlots(record) {
    const [start, end] = reservationWindow(record);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 2 * 3600000) {
        return [];
    }
    const first = Math.floor(start / QUARTER);
    return quarters(first, Math.ceil(end / QUARTER) - first);
}

async function readLocks(tx, record, slots = reservationSlots(record)) {
    return Promise.all(slots.map(slot => tx.get(slotRef(record.stationId, record.chargerId, slot))));
}

function setLocks(tx, record, reservationId, locks, expiresMs, charging) {
    for (const lock of locks) {
        const slot = Number(lock.id.slice(lock.id.lastIndexOf(":") + 1));
        tx.set(lock.ref, { chargerId: record.chargerId, slot, reservationId, expiresMs, charging });
    }
}

function releaseLocks(tx, locks, reservationId) {
    for (const lock of locks) {
        if (lock.data()?.reservationId === reservationId) tx.delete(lock.ref);
    }
}

export async function book({ user, stationId, chargerId, slot, length, previousId }) {
    const bookingRef = doc(bookings);
    const oldRef = previousId && doc(bookings, previousId);
    const target = { stationId, chargerId, slot, length };

    await runTransaction(db, async tx => {
        const [stationSnap, oldSnap, locks] = await Promise.all([
            tx.get(doc(db, "stations", stationId)),
            oldRef ? tx.get(oldRef) : null,
            readLocks(tx, target)
        ]);
        const station = stationSnap.data();
        const chargerIndex = station?.chargers?.findIndex(charger => charger.chargerId === chargerId) ?? -1;
        const charger = station?.chargers?.[chargerIndex];
        if (!station || station.archived || !charger || chargerStatus(charger) === "Out of Service") {
            throw new BookingError("This charger is out of service. Choose a different charger.");
        }

        const old = oldSnap?.data();
        const now = Date.now();
        if (!Number.isInteger(slot) || ![1, 2, 4].includes(length)
            || (slot + 12) % 96 + length > 96 || slot * QUARTER <= now) {
            throw new BookingError("Choose an upcoming start time.");
        }
        if (oldRef && (!old || old.driverId !== user.uid || old.stationId !== stationId
            || old.chargerId !== chargerId || reservationWindow(old)[0] <= now
            || !["Reserved", "Active"].includes(old.status))) {
            throw new BookingError("This reservation can no longer be rescheduled.");
        }
        if (locks.some(lock => {
            const data = lock.data();
            return data && data.reservationId !== previousId && data.expiresMs > now;
        })) {
            throw new BookingError("That time is already booked. Choose another start time.");
        }

        const oldOnlySlots = old ? reservationSlots(old).filter(part => part < slot || part >= slot + length) : [];
        const oldLocks = oldOnlySlots.length ? await readLocks(tx, old, oldOnlySlots) : [];
        const record = {
            ...target,
            driverId: user.uid,
            stationName: station.name,
            chargerIndex,
            status: "Reserved",
            createdAt: serverTimestamp(),
            previousId: previousId || null,
            pricePerKwh: charger.pricePerKwh,
            powerKw: charger.type?.includes("DC") ? 50 : 11
        };
        if (oldRef) {
            releaseLocks(tx, oldLocks, previousId);
            tx.update(oldRef, {
                status: "Cancelled",
                endedAt: serverTimestamp(),
                replacementId: bookingRef.id
            });
        }
        tx.set(bookingRef, record);
        setLocks(tx, record, bookingRef.id, locks, slot * QUARTER + CHECK_IN_GRACE, false);
    });

    return bookingRef.id;
}

export async function changeBooking(id, user, action) {
    const ref = doc(bookings, id);
    await runTransaction(db, async tx => {
        const record = (await tx.get(ref)).data();
        if (!record || record.driverId !== user.uid) throw new BookingError("Booking not found.");

        const [start, end] = reservationWindow(record);
        const now = Date.now();
        const state = bookingState(record, now);
        const locks = await readLocks(tx, record);

        if (action === "check-in") {
            if (record.status !== "Reserved" || state !== "Reserved" || now < start || now >= end) {
                throw new BookingError("Check-in opens at the start time and closes five minutes later.");
            }
            const station = (await tx.get(doc(db, "stations", record.stationId))).data();
            const charger = station?.chargers?.find(item => item.chargerId === record.chargerId);
            if (!station || station.archived || !charger || chargerStatus(charger) !== "Available") {
                throw new BookingError("This charger is unavailable for check-in. Contact the station operator.");
            }
            if (locks.some(lock => lock.data()?.reservationId !== id)) {
                throw new BookingError("Your check-in window has closed.");
            }
            const chargerIndex = station.chargers.indexOf(charger);
            tx.update(ref, { status: "Charging", checkedInAt: serverTimestamp(), chargerIndex });
            setLocks(tx, record, id, locks, end, true);
            return;
        }

        const cancel = action === "cancel" && state === "Reserved";
        const stop = action === "stop" && state === "Charging";
        if (!cancel && !stop) throw new BookingError("This booking has already ended.");

        releaseLocks(tx, locks, id);
        tx.update(ref, { status: cancel ? "Cancelled" : "Completed", endedAt: serverTimestamp() });
    });
}