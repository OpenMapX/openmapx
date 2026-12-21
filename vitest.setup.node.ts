// Setup for the `node` vitest project.
//
// Unit suites may load the real auth module through administrative consumers.
// Supply an explicit test credential here; production still requires its own
// configured secret, and secret-policy tests pass isolated environments.
process.env.BETTER_AUTH_SECRET ??= "openmapx-node-tests-only-auth-secret";
