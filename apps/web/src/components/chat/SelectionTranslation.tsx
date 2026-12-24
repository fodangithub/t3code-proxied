import { nativeLanguageName } from "@t3tools/client-runtime/locales";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { TRANSLATION_LANGUAGES, type TranslateTextInput } from "@t3tools/contracts/server";
import { useGT } from "gt-react";
import { LanguagesIcon, XIcon } from "lucide-react";
import { useId, useLayoutEffect, useRef } from "react";

import { workspaceAreaProps } from "~/lib/workspaceFocus";
import {
  closeTranslation,
  useSelectionTranslator,
  useTranslationCards,
  type TranslationCard,
} from "~/selectionTranslationStore";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useChatCanvas } from "./ChatCanvasContext";
import { createMarkdownRenderer } from "./markdownRenderer";
import { MessageCopyButton } from "./MessageCopyButton";

// Keep translation output separate from chat actions and avoid fetching model-supplied media.
const translationMarkdown = createMarkdownRenderer({
  markdown: { math: false, breaks: true, escapeHtml: true, insights: false, extensions: {} },
  urlTransform: (url, key) => (key === "href" && /^https?:\/\//i.test(url) ? url : ""),
  components: {
    a: ({ href, children }) =>
      href ? (
        <a href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      ) : (
        <>{children}</>
      ),
    img: ({ alt }) => <>{alt}</>,
    table: ({ children }) => (
      <div className="chat-markdown-table-container overflow-x-auto">
        <table>{children}</table>
      </div>
    ),
  },
});

type Language = TranslateTextInput["targetLanguage"];

export function SelectionTranslations({
  threadRef,
  composerHeight,
  detailsOpen,
}: {
  threadRef: ScopedThreadRef;
  composerHeight: number;
  detailsOpen: boolean;
}) {
  const cards = useTranslationCards(threadRef);
  const translate = useSelectionTranslator(threadRef);
  const canvas = useChatCanvas();
  const details = detailsOpen ? canvas?.detailsCardPlacement : null;
  const top = canvas?.detailsCardTopInset ?? 0;
  const right = details ? details.right + details.width : 0;
  const stack = useRef<HTMLDivElement>(null);
  const newest = cards[0]?.id;
  const lastNewest = useRef(newest);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal and focus newly requested cards without moving focus on completion or thread switches
  useLayoutEffect(() => {
    if (stack.current && newest !== undefined && newest > (lastNewest.current ?? 0)) {
      stack.current.scrollTop = 0;
      stack.current.querySelector<HTMLElement>('[role="group"]')?.focus({ preventScroll: true });
    }
    lastNewest.current = newest;
  }, [newest]);

  if (cards.length === 0) return null;
  return (
    <div
      {...workspaceAreaProps("translations", 2)}
      ref={stack}
      className="absolute z-35 flex max-w-full flex-col gap-2 overflow-y-auto overscroll-contain p-3"
      style={{
        top,
        right,
        width: `clamp(18rem, calc((100% - ${right}px) / 2), 25.5rem)`,
        maxHeight: `min(60%, max(8rem, calc(100% - ${composerHeight + top}px)))`,
      }}
    >
      {cards.map((card) => (
        <SelectionTranslation
          key={card.id}
          card={card}
          onTranslate={translate ? (language) => void translate({ card, language }) : null}
          onClose={() => closeTranslation(threadRef, card.id)}
        />
      ))}
    </div>
  );
}

function SelectionTranslation({
  card,
  onTranslate,
  onClose,
}: {
  card: TranslationCard;
  onTranslate: ((language: Language) => void) | null;
  onClose: () => void;
}) {
  const gt = useGT();
  const sourceId = useId();
  const { input, result } = card;
  const language = input.targetLanguage;
  return (
    <div
      role="group"
      tabIndex={-1}
      aria-label={gt`Translation`}
      aria-describedby={sourceId}
      aria-keyshortcuts="Escape"
      className="min-w-0 shrink-0 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onDoubleClick={(event) => {
        const target = event.target as Element;
        if (!event.currentTarget.contains(target) || target.closest("button, .chat-markdown"))
          return;
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing)
          return;
        if (!event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="flex select-none items-center gap-1">
        <Select<Language>
          value={language}
          disabled={!onTranslate}
          onValueChange={(value) => {
            if (value && value !== language) onTranslate?.(value);
          }}
        >
          <SelectTrigger variant="ghost" size="compact" aria-label={gt`Translate to`}>
            <LanguagesIcon aria-hidden="true" />
            <SelectValue>{nativeLanguageName(language)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {TRANSLATION_LANGUAGES.map((locale) => (
              <SelectItem key={locale} value={locale}>
                {nativeLanguageName(locale)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <div className="ml-auto flex items-center">
          {result.status === "ready" ? (
            <MessageCopyButton
              text={result.text}
              label={gt`Copy translation`}
              size="icon-xs"
              variant="ghost"
            />
          ) : null}
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt`Close`}
            onClick={onClose}
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div
        id={sourceId}
        dir="auto"
        className="mx-2 mt-1 max-h-16 overflow-y-auto select-none text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground"
      >
        {input.text}
      </div>
      <div
        role="status"
        className="max-h-[min(40vh,20rem)] overflow-y-auto px-2 py-1.5 text-sm leading-relaxed"
      >
        {result.status === "ready" ? (
          <div lang={language} className="chat-markdown min-w-0 select-text wrap-anywhere">
            {translationMarkdown.element(translationMarkdown.parse(result.text))}
          </div>
        ) : result.status === "loading" ? (
          <span className="text-muted-foreground">{gt`Translating…`}</span>
        ) : (
          <div className="flex flex-col items-start gap-2">
            <span>{gt`Translation failed. Check the translation model in Settings → Threads.`}</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!onTranslate}
              onClick={() => onTranslate?.(language)}
            >
              {gt`Try again`}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
