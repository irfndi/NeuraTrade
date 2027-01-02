# Typecheck toolchain

`bun run typecheck` uses `tsc --noEmit` (TypeScript 7.1.2) and is the gate for
this service. It must stay at zero errors.

The committed `proto/telegram_service.ts` is generated from the root
`protos/telegram_service.proto` with `protoc-gen-ts_proto` v2.25.7. Do not edit
the generated file by hand; regenerate it from the proto source when the schema
changes.

The previous tsrs conformance note is retired: the regenerated bindings no
longer contain the `Exact<P, I extends P>` constraint that TypeScript 7.1.2
rejected.
