# Inject provider contract fixture

`v2/vectors.json` is vendored byte-for-byte from palladin-protocol
`contracts/inject-provider/v2/vectors.json` at commit
`d8b947a00afc0822c2c9039a0c9ebd2250cad030`.

The vectors contain synthetic inputs only. They freeze the Native Messaging
handshake (`palladin.inject-provider.v2`: X-Wing KEM and a hybrid Ed25519 +
ML-DSA-65 host signature) and the encrypted frame boundary shared by the CLI
host and extension. Application messages inside the frames keep
`palladin.inject-provider.v1`. Update it only together with the producer
contract and both contract suites.
