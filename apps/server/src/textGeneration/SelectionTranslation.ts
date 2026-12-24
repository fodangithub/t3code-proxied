import type { TranslateTextInput } from "@t3tools/contracts/server";
import { TextGeneratorError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";

export class SelectionTranslation extends Context.Service<
  SelectionTranslation,
  {
    readonly translate: (
      input: TranslateTextInput,
    ) => Effect.Effect<{ readonly translation: string }, TextGeneratorError>;
  }
>()("t3/textGeneration/SelectionTranslation") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const generation = yield* TextGeneration.TextGeneration;
  return SelectionTranslation.of({
    translate: Effect.fn("SelectionTranslation.translate")(
      function* (input) {
        const { textGenerationModelSelection, translationModelSelection, translationPrompt } =
          yield* settings.getSettings;
        // CLI providers need a working directory. Keep the selection separate from the checkout.
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-translate-" });
        const result = yield* generation.generateTranslation({
          ...input,
          cwd,
          modelSelection: translationModelSelection ?? textGenerationModelSelection,
          prompt: translationPrompt,
        });
        const translation = result.translation.trim();
        if (!translation) {
          return yield* new TextGeneratorError({ detail: "Empty translation." });
        }
        return { translation };
      },
      Effect.scoped,
      Effect.timeout("60 seconds"),
      Effect.mapError((cause) =>
        cause._tag === "TextGeneratorError"
          ? cause
          : new TextGeneratorError({
              detail:
                cause._tag === "TimeoutError"
                  ? "Translation timed out."
                  : "Could not translate selection.",
            }),
      ),
    ),
  });
});

export const layer = Layer.effect(SelectionTranslation, make);
