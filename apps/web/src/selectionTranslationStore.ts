import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { TranslateTextInput } from "@t3tools/contracts/server";
import { create } from "zustand";

import { serverEnvironment } from "./state/server";
import { useAtomCommand } from "./state/use-atom-command";

type Language = TranslateTextInput["targetLanguage"];

export interface TranslationCard {
  readonly id: number;
  readonly input: TranslateTextInput;
  readonly result:
    | { status: "loading"; request: AbortController }
    | { status: "ready"; text: string }
    | { status: "failed" };
}

interface ThreadTranslations {
  readonly language: Language;
  readonly cards: readonly TranslationCard[];
}

const empty: ThreadTranslations = { language: "zh", cards: [] };
const useTranslations = create<Record<string, ThreadTranslations>>(() => ({}));

export function useTranslationCards(threadRef: ScopedThreadRef) {
  const key = scopedThreadKey(threadRef);
  return useTranslations((state) => (state[key] ?? empty).cards);
}

export function useSelectionTranslator(threadRef: ScopedThreadRef) {
  const { environmentId } = threadRef;
  const permitted = useAtomValue(serverEnvironment.translateText.permissionAtom(environmentId));
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.textTranslation === true,
  );
  const translateText = useAtomCommand(serverEnvironment.translateText, { reportFailure: false });
  if (!permitted || !supported) return null;

  return async (
    source:
      | Pick<TranslateTextInput, "text" | "context">
      | { card: TranslationCard; language: Language },
  ) => {
    const key = scopedThreadKey(threadRef);
    const { cards, language } = useTranslations.getState()[key] ?? empty;
    const previous = "card" in source ? source.card : undefined;
    if (previous && !cards.includes(previous)) return;
    if (previous?.result.status === "loading") previous.result.request.abort();
    const request = new AbortController();
    const input =
      "card" in source
        ? { ...source.card.input, targetLanguage: source.language }
        : { ...source, targetLanguage: language };
    const card: TranslationCard = {
      id: previous?.id ?? (cards[0]?.id ?? 0) + 1,
      input,
      result: { status: "loading", request },
    };
    useTranslations.setState({
      [key]: {
        language:
          previous?.input.targetLanguage === input.targetLanguage ? language : input.targetLanguage,
        cards: previous ? cards.map((item) => (item === previous ? card : item)) : [card, ...cards],
      },
    });
    const response = await translateText({ environmentId, input }, { signal: request.signal });
    if (request.signal.aborted) return;
    const result: TranslationCard["result"] =
      response._tag === "Success"
        ? { status: "ready", text: response.value.translation }
        : { status: "failed" };
    const current = useTranslations.getState()[key];
    if (!current) return;
    useTranslations.setState({
      [key]: {
        ...current,
        cards: current.cards.map((item) => (item === card ? { ...card, result } : item)),
      },
    });
  };
}

export function closeTranslation(threadRef: ScopedThreadRef, id: number | "all") {
  const key = scopedThreadKey(threadRef);
  const state = useTranslations.getState();
  const current = state[key];
  if (!current) return;
  for (const card of current.cards) {
    if (id !== "all" && card.id !== id) continue;
    if (card.result.status === "loading") card.result.request.abort();
  }
  if (id === "all") {
    const { [key]: _removed, ...remaining } = state;
    useTranslations.setState(remaining, true);
  } else {
    useTranslations.setState({
      [key]: { ...current, cards: current.cards.filter((card) => card.id !== id) },
    });
  }
}
