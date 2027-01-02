import type { Logger } from "pino"
import { z } from "zod"
import { MAX_MESSAGE_LENGTH, type Translation, translationSchema } from "./contract"
import { isForeign, isRead } from "./language"

/** Azure Translator's Europe endpoint: the text is processed in Europe, wherever the resource is. */
const ENDPOINT = "https://api-eur.cognitive.microsofttranslator.com/translate?api-version=3.0&to=en"
/** For the language check and Azure together: the bot waits for the answer before it posts the card. */
const TIMEOUT_MS = 4_000

const answerSchema = z.tuple([
  z.object({
    detectedLanguage: z.object({ language: translationSchema.shape.from }),
    translations: z.tuple([z.object({ text: z.string() })]),
  }),
])

export type TranslatorOptions = {
  /** Without both, nothing is translated. */
  key: string | undefined
  region: string | undefined
  isOn: () => boolean
  logger: Pick<Logger, "warn">
  fetch?: (url: string, init: RequestInit) => Promise<Response>
}

/** Translates into English the messages in neither Italian nor English; only those leave this server. */
export function createTranslator({ key, region, isOn, logger, fetch: send = fetch }: TranslatorOptions) {
  async function ask(
    text: string,
    credentials: { key: string; region: string },
    signal: AbortSignal
  ): Promise<Translation> {
    const response = await send(ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "ocp-apim-subscription-key": credentials.key,
        "ocp-apim-subscription-region": credentials.region,
      },
      body: JSON.stringify([{ Text: text }]),
      signal,
    })
    // 403 is also what the free tier answers once the month's characters are used up.
    if (!response.ok) throw new Error(`Azure Translator answered ${response.status}`)
    const answer = answerSchema.safeParse(await response.json())
    if (!answer.success) throw new Error("Azure Translator's answer has an unknown shape")
    const [{ detectedLanguage, translations }] = answer.data
    // Without halving an emoji.
    const translated = translations[0].text.slice(0, MAX_MESSAGE_LENGTH).replace(/[\ud800-\udbff]$/, "")
    return { text: translated, from: detectedLanguage.language }
  }

  return {
    /** Null when there is nothing to translate, or no way to. Never throws: a card must not wait for this. */
    async translate(text: string): Promise<Translation | null> {
      if (!key || !region || !isOn()) return null
      const signal = AbortSignal.timeout(TIMEOUT_MS)
      try {
        if (!(await isForeign(text))) return null
        const translation = await ask(text, { key, region }, signal)
        // Azure knows better than the check above.
        return isRead(translation.from) || translation.text.trim() === "" ? null : translation
      } catch (error) {
        logger.warn({ err: error }, "[MODERATION] cannot translate a message")
        return null
      }
    },
  }
}
