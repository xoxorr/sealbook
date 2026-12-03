# sealbook latency (2026-12-03T10:51:45.684Z, v24.22.1, Apple M2)

## small (echo)
direct round trip: p50 0.0253 ms, p99 0.0541 ms
batched: round trip p50 0.0342 ms / p99 0.144 ms; added vs direct p50 0.0089 ms / p99 0.0899 ms; in-process c2s p50 2.667 µs p99 13.583 µs, s2c p50 2.458 µs p99 11.208 µs
sync: round trip p50 8.6297 ms / p99 12.5122 ms; added vs direct p50 8.6044 ms / p99 12.4581 ms; in-process c2s p50 4392.541 µs p99 6730.792 µs, s2c p50 3818 µs p99 6314.917 µs

## large (256 KB result)
direct round trip: p50 1.2535 ms, p99 5.6107 ms
batched: round trip p50 2.0948 ms / p99 7.0397 ms; added vs direct p50 0.8413 ms / p99 1.429 ms; in-process c2s p50 9.333 µs p99 39.042 µs, s2c p50 390.167 µs p99 741.584 µs
sync: round trip p50 15.1742 ms / p99 24.5664 ms; added vs direct p50 13.9207 ms / p99 18.9557 ms; in-process c2s p50 3837.167 µs p99 6012.25 µs, s2c p50 7511 µs p99 10861.375 µs

throughput (5000 calls, 32 concurrent): direct 356304/s, gateway 174688/s
