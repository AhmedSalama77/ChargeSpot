import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-app.js";
import { getAuth, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js";
import { getFirestore, connectFirestoreEmulator, doc, getDoc } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";

const useEmulators = ["localhost", "127.0.0.1"].includes(location.hostname)
    && new URLSearchParams(location.search).get("emulator") === "1";
const app = initializeApp(useEmulators ? {
    apiKey: "demo-chargespot", projectId: "demo-chargespot", authDomain: "demo-chargespot.firebaseapp.com"
} : {
    apiKey: "AIzaSyCAdRddgP3v4PlIvlKqRXTE3cmafIDvhdM",
    authDomain: "riyadh-ev-map-e4b2f.firebaseapp.com",
    projectId: "riyadh-ev-map-e4b2f",
    storageBucket: "riyadh-ev-map-e4b2f.firebasestorage.app",
    messagingSenderId: "994932892653",
    appId: "1:994932892653:web:700a6234b1e7343d87bde4"
});

export const auth = getAuth(app);
export const db = getFirestore(app);
export function page(name) {
    return name + (useEmulators ? (name.includes("?") ? "&" : "?") + "emulator=1" : "");
}
if (useEmulators) {
    connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
    connectFirestoreEmulator(db, "127.0.0.1", 8080);
}

export async function account(user) {
    const [profile, token] = await Promise.all([
        getDoc(doc(db, "users", user.uid)), user.getIdTokenResult()
    ]);
    const data = profile.data();
    return { data, admin: token.claims.admin === true || data?.role === "admin" };
}

export function node(tag, content, className) {
    const element = document.createElement(tag);
    if (content != null) element.textContent = content;
    if (className) element.className = className;
    return element;
}

export function button(label, action, className) {
    const element = node("button", label, className);
    element.type = "button";
    element.addEventListener("click", action);
    return element;
}

export function message(error, fallback) {
    console.error(error);
    if (error instanceof BookingError) return error.message;
    if (error.code === "permission-denied") return "Firestore rejected this request. Refresh and check your account or the project rules.";
    if (error.code === "unavailable") return "The database is unreachable. Reconnect and try again.";
    return fallback;
}

export class BookingError extends Error {}