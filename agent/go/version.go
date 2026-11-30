package main

// version reported to the panel and printed by --version. It must equal
// AGENT_VERSION in host/version.js, but it is independent of the panel's own
// version: bump it only when this program changes, otherwise every panel-only
// release would flag every host as out of date and force a reinstall.
const version = "0.5.0"
