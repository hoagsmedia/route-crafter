# API

In token mode send `Authorization: Bearer <token>`. In Tailscale mode the proxy supplies the identity.

| Operation | Endpoint |
| --- | --- |
| List / create planned routes | `GET /api/routes`, `POST /api/routes` |
| Read / update / delete route | `GET`, `PUT`, `DELETE /api/routes/:id` |
| List / create actual hikes | `GET /api/activities`, `POST /api/activities` |
| Read / idempotently upload / delete actual hike | `GET`, `PUT`, `DELETE /api/activities/:id` |

Documents contain `name`, `points: [{lat,lng,altitude?,time?}]`, and `checkpoints: [{lat,lng,name}]`. Activities additionally require ISO-8601 `startedAt` and `endedAt`, and may include `routeId` and `source` (`ios`, `healthkit`, or `browser`). The server computes distance, assigns IDs for POST, and returns `id`, `distance`, and `updatedAt`.
