// Loaded into every test process (node --test --import). Tests choose their own session
// ids, so none may land in the random holdout, and the environment of whoever runs the
// suite (an agent's AMEM_CONTEXT, a `claude -p` entrypoint) must not change hook output.
// Child processes spawned by tests inherit these.
process.env.AMEM_HOLDOUT_PERCENT = "0";
delete process.env.AMEM_CONTEXT;
delete process.env.CLAUDE_CODE_ENTRYPOINT;
