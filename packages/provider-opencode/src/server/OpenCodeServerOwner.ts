import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

const OPENCODE_SERVER_IDLE_TTL = "30 seconds";

interface ServerLease {
  readonly server: OpenCodeRuntime.OpenCodeServerProcess;
  readonly scope: Scope.Closeable;
  borrowers: number;
}

export class OpenCodeServerOwner extends Context.Service<
  OpenCodeServerOwner,
  {
    readonly withServer: <A, E, R>(
      use: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
    /** Stops a server no one is borrowing now instead of waiting out its idle TTL. */
    readonly closeIdle: Effect.Effect<void>;
    /** New work needs a fresh server. Existing borrowers keep theirs until they release it. */
    readonly retire: Effect.Effect<void>;
    /** Whether a server is up, borrowed or in its idle TTL; never starts one. */
    readonly isRunning: Effect.Effect<boolean>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeServerOwner") {}

export const make = Effect.fn("OpenCodeServerOwner.make")(function* (input: {
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv | Effect.Effect<NodeJS.ProcessEnv>;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const ownerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const mutex = yield* Semaphore.make(1);
  let current: ServerLease | undefined;
  let idleCloseFiber: Fiber.Fiber<void, never> | undefined;
  let closed = false;

  const cancelIdleClose = Effect.fn("OpenCodeServerOwner.cancelIdleClose")(function* () {
    const fiber = idleCloseFiber;
    idleCloseFiber = undefined;
    if (fiber !== undefined) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
  });

  const closeServer = Effect.fn("OpenCodeServerOwner.closeServer")(function* (lease: ServerLease) {
    if (current === lease) current = undefined;
    yield* Scope.close(lease.scope, Exit.void);
  });

  const watchServerExit = Effect.fn("OpenCodeServerOwner.watchServerExit")(function* (
    lease: ServerLease,
  ) {
    yield* lease.server.exitCode;
    yield* mutex.withPermit(
      Effect.gen(function* () {
        if (current === lease) yield* cancelIdleClose();
        yield* closeServer(lease);
      }),
    );
  });

  const acquireServer = mutex.withPermit(
    Effect.gen(function* () {
      // A server started after the finalizer ran would outlive every scope that could close it.
      if (closed) {
        return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
          operation: "startOpenCodeServerProcess",
          detail: "The OpenCode server owner has already shut down.",
        });
      }
      yield* cancelIdleClose();
      if (current !== undefined) {
        if (yield* current.server.isRunning) {
          current.borrowers += 1;
          return current;
        }
        yield* closeServer(current);
      }

      const environment = Effect.isEffect(input.environment)
        ? yield* input.environment
        : input.environment;
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const serverScope = yield* Scope.fork(ownerScope);
          const started = yield* Effect.exit(
            restore(
              runtime
                .startOpenCodeServerProcess({
                  binaryPath: input.binaryPath,
                  directory: input.directory,
                  ...(input.serverPassword !== undefined
                    ? { serverPassword: input.serverPassword }
                    : {}),
                  ...(environment ? { environment } : {}),
                  ...(input.verify ? { verify: input.verify } : {}),
                })
                .pipe(Effect.provideService(Scope.Scope, serverScope)),
            ),
          );
          if (Exit.isFailure(started)) {
            yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore);
            return yield* Effect.failCause(started.cause);
          }

          current = { server: started.value, scope: serverScope, borrowers: 1 };
          yield* watchServerExit(current).pipe(Effect.forkIn(ownerScope));
          return current;
        }),
      );
    }),
  );

  const releaseServer = (lease: ServerLease) =>
    mutex.withPermit(
      Effect.gen(function* () {
        lease.borrowers -= 1;
        if (lease.borrowers > 0) return;
        if (lease !== current) return yield* closeServer(lease);
        yield* cancelIdleClose();
        idleCloseFiber = yield* Effect.sleep(OPENCODE_SERVER_IDLE_TTL).pipe(
          Effect.andThen(
            mutex.withPermit(
              Effect.gen(function* () {
                if (current !== lease || lease.borrowers > 0) {
                  return;
                }
                idleCloseFiber = undefined;
                yield* closeServer(lease);
              }),
            ),
          ),
          Effect.forkIn(ownerScope),
        );
      }),
    );

  yield* Effect.addFinalizer(() =>
    mutex.withPermit(
      Effect.gen(function* () {
        closed = true;
        yield* cancelIdleClose();
        if (current !== undefined) yield* closeServer(current);
      }),
    ),
  );

  const retire = (includeBorrowed: boolean) =>
    mutex.withPermit(
      Effect.gen(function* () {
        if (current === undefined || (!includeBorrowed && current.borrowers > 0)) return;
        yield* cancelIdleClose();
        if (current.borrowers === 0) yield* closeServer(current);
        else current = undefined;
      }),
    );

  return OpenCodeServerOwner.of({
    closeIdle: retire(false),
    retire: retire(true),
    isRunning: Effect.sync(() => current !== undefined),
    withServer: Effect.fn("OpenCodeServerOwner.withServer")(function (use) {
      return Effect.uninterruptibleMask((restore) =>
        restore(acquireServer).pipe(
          Effect.flatMap((lease) =>
            restore(use(lease.server)).pipe(Effect.ensuring(releaseServer(lease))),
          ),
        ),
      );
    }),
  });
});

/** @public */
export const layer = (input: {
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
}) => Layer.effect(OpenCodeServerOwner, make(input));
