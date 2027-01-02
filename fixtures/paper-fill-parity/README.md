# Paper-fill parity fixtures

`scenarios.json` is the frozen TypeScript oracle for the isolated Blood paper-fill shadow port. Each case has deterministic `inputs` and the TypeScript observation in `ts`.

Regenerate only when the TypeScript production behavior intentionally changes:

```sh
make blood-paper-fill-parity
```

The Makefile target checks these goldens and runs seeded differential fuzz through `services/neuratrade-cli-ts/scripts/blood-paper-fill-oracle.ts` and `blood/src/paper_fill_parity.blood`.
