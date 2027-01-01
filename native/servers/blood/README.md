# Experimental Blood memory worker

[Build the server and verify recall from your agent](../../../docs/native-servers.md).
Choose the Blood build in that guide. Run one worker in a private iii namespace.
The CLI and capture hooks still require Node.js.

To bring existing records across, [migrate a stopped backup](../README.md#migrate-a-stopped-backup)
before starting the worker. Review [feature coverage](../README.md#what-works)
and [workspace permissions](../README.md#workspaces) before switching clients.

To test the worker from this directory with the [pinned compiler](https://github.com/anomalyco/blood/releases/tag/v0.0.23), run

```sh
blood pkg fetch
blood test
```

The [cross-language checks](../README.md#build-and-test) also exercise HTTP,
MCP and recovery when a different worker reopens the same store.
