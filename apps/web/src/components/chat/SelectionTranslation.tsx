import { nativeLanguageName } from "@t3tools/client-runtime/locales";
import { TRANSLATION_LANGUAGES, type TranslateTextInput } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { LanguagesIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { PortalContainerContext } from "../ui/portal-container";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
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
export type TranslationResult =
  | { status: "loading" }
  | { status: "ready"; text: string }
  | { status: "failed" };

export function SelectionTranslation({
  language,
  result,
  onTranslate,
  onClose,
}: {
  language: Language;
  result: TranslationResult;
  onTranslate: (language: Language) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  // Keep the picker inside the selection toolbar so choosing a language doesn't dismiss it.
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <div ref={setContainer} className="w-96 min-w-0 max-w-full">
      <div className="flex items-center gap-1">
        <PortalContainerContext value={container ?? undefined}>
          <Select<Language>
            value={language}
            onValueChange={(value) => {
              if (value && value !== language) onTranslate(value);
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
        </PortalContainerContext>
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
        role="status"
        className="max-h-[min(40vh,20rem)] overflow-y-auto overscroll-contain px-2 py-1.5 text-sm leading-relaxed"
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
            <Button type="button" size="xs" variant="outline" onClick={() => onTranslate(language)}>
              {gt`Try again`}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
