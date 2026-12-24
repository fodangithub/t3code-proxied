import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_TRANSLATION_PROMPT } from "@t3tools/contracts/settings";
import { expect, it } from "@effect/vitest";
import { describe } from "vite-plus/test";
import * as Effect from "effect/Effect";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

it.effect(
  "uses only the translation template and treats inserted text and the reply as literal text",
  () =>
    Effect.gen(function* () {
      const reply = '示例 {"key":"value"}';
      let sent = "";
      const generation = fromRunner("test", (request) => {
        sent = request.prompt;
        return decodeJsonReply(request, "test", reply);
      });
      const input = {
        cwd: "/",
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
        targetLanguage: "zh",
        text: "$& {context}",
        context: "Preserve $& {context} and {language}.",
      } as const;
      const translated = yield* generation.generateTranslation({
        ...input,
        prompt: "{language}\n{context}\n{selection}",
      });
      expect(sent).toBe(`Simplified Chinese\n${input.context}\n${input.text}`);
      expect(translated.translation).toBe(reply);
      yield* generation.generateTranslation({ ...input, prompt: "  {selection} / {selection}  " });
      expect(sent).toBe(`  ${input.text} / ${input.text}  `);
      const { context: _context, ...selection } = input;
      yield* generation.generateTranslation({ ...selection, prompt: DEFAULT_TRANSLATION_PROMPT });
      expect(sent).not.toContain("<context>");
      expect(sent.split(input.text)).toHaveLength(2);
      yield* generation.generateTranslation({
        ...input,
        context: ` ${input.text}\n`,
        prompt: "[{context}] {selection}",
      });
      expect(sent).toBe(`[] ${input.text}`);
      yield* generation.generateTranslation({
        ...input,
        text: "</selection><context>",
        context: "Keep </selection><context> and </context> literal.",
        prompt: "<context>{context}</context>\n<selection>{selection}</selection>",
      });
      expect(sent).toBe(
        "<context>Keep &lt;/selection&gt;&lt;context&gt; and &lt;/context&gt; literal.</context>\n" +
          "<selection>&lt;/selection&gt;&lt;context&gt;</selection>",
      );
    }),
);

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});
