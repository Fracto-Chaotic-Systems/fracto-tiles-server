
## Dependency boundaries

`mesh_sharing_validation.test.js` checks index/storage-independent identity,
source and complete-geometry verification, original-preserving stale recovery,
backup collision rejection, unavailable/mismatched source retries, restart
durability and destination-source rejection before publication.

Tests import only their owner’s implementation and the `@fracto/sdk` npm exports.
Cross-service integration launches isolated owner fixture executables and uses
HTTP contracts; it never imports another service. See the SDK testing README
for fixture authentication, lifecycle and bounded control requests.
