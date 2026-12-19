# ChargeSpot

[Open ChargeSpot](https://ahmedsalama77.github.io/ChargeSpot/)

ChargeSpot helps EV drivers in Riyadh find a compatible charger, reserve a time slot and track a charging session. The web app simulates charging costs in Saudi riyals (SAR). Administrators can monitor occupancy and manage the charging network.

## Reserve a charger

1. Sign in with your email and password or create a driver account.
2. Find a station on the map. Filter by connector, availability or price per kWh. Allow location access to filter by distance.
3. Pick a charger and reserve **15, 30 or 60 minutes**. Times use Riyadh time (UTC+3).
4. Open **Upcoming and active** to reschedule or cancel. When your slot starts, select **Check In to Start** within five minutes.
5. Review the session and its simulated cost under **Charging history**.

For example, a 30-minute reservation at 14:00 occupies the 14:00 and 14:15 slots. ChargeSpot checks both slots in one Firestore transaction so two drivers cannot reserve the same charger for overlapping times.

## Manage the network

The [admin dashboard](https://ahmedsalama77.github.io/ChargeSpot/admin.html) requires an administrator account. It shows current charger occupancy, session counts and simulated revenue. Administrators can manage stations, chargers and driver accounts.

## Run locally

The frontend uses browser JavaScript modules, HTML and CSS. No build step is required. Use a local HTTP server because browsers restrict module loading from local files.

With Git and Python 3 installed, run:

```sh
git clone https://github.com/AhmedSalama77/ChargeSpot.git
cd ChargeSpot
python -m http.server 8000 --bind 127.0.0.1
```

On Windows, use `py` instead of `python` if needed. The browser needs internet access to load Firebase, Leaflet and OpenStreetMap tiles.

**Choose your data environment before signing in.**

- **Hosted Firebase:** [Open the local frontend](http://127.0.0.1:8000/). By default, even a local copy connects to the configured hosted project. Changes can affect shared data.
- **Local testing:** [Open in emulator mode](http://127.0.0.1:8000/?emulator=1). Start Firebase Authentication on port `9099` and Cloud Firestore on port `8080` for project `demo-chargespot` first. The repository does not include emulator configuration or sample stations. A fresh database starts empty.

## Code guide

| Area | Files | Responsibility |
| --- | --- | --- |
| Driver app | [index.html](index.html), [app.js](app.js) | Account screens, Leaflet map, station filters and booking history |
| Scheduling | [booking-time.js](booking-time.js) | Riyadh time, slot availability, check-in window and cost calculation |
| Reservations | [bookings.js](bookings.js) | Firestore transactions and slot locks for booking changes |
| Administration | [admin.html](admin.html), [admin.js](admin.js) | Station management, driver accounts and usage reports |
| Shared services | [firebase.js](firebase.js), [style.css](style.css) | Firebase connections, account helpers and shared styles |
