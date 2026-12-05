# Contributing

The web app uses plain browser JavaScript without a bundler. Run `npm ci` and `npm test` with Node 24.22.1 or later and Python 3 before opening a pull request.

- Keep private routes, hikes and account records on the user’s server. Document each outside provider request in [docs/PRIVACY.md](docs/PRIVACY.md), including what it receives. Keep credentials out of the repository.
- Store planned routes and recorded GPS tracks separately. Use stable, idempotent IDs for uploads. Keep the recording on the device if an upload fails.
- Treat a failed trail snap as a failed edit. A straight leg requires an explicit choice. Walking access and routing rules apply only to walking.
- Check map features in both the flat and 3D views. Use documented integrations and assets you have permission to distribute. Do not copy other products’ assets or private APIs.
