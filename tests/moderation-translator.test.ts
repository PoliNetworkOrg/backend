import { describe, expect, it, vi } from "vitest"
import { isForeign } from "@/moderation/language"
import { createTranslator, type TranslatorOptions } from "@/moderation/translator"

describe("isForeign", () => {
  it.each([
    "来收米 日入9K 两分钟一单 @example_contact",
    "PG电子",
    "Привет, есть работа",
    "ciao 你好",
    "τι κάνεις",
    "Καλημέρα σε όλους",
    "مرحبا بالجميع",
    "Hola a todos, alguien tiene los apuntes de ayer?",
    "eres un idiota",
    "Bonjour à tous, je cherche une chambre à Milan",
    "Ich suche ein Zimmer in Mailand ab Februar",
    "Merhaba arkadaşlar, Milano'da ev arıyorum",
    "Procuro um quarto em Milão a partir de fevereiro",
    "Bună ziua, caut o cameră în Milano",
    "Pershendetje, kerkoj nje dhome ne Milano",
  ])("finds another language in %j", async (text) => {
    expect(await isForeign(text)).toBe(true)
  })

  it.each([
    "",
    "👍👍",
    "ahahahah",
    "lol ok",
    "vaffanculo",
    "raga qlc sa qnd esce il voto di analisi?",
    "Cerco coinquilino da settembre, zona Città Studi, no perditempo",
    "Sei un idiota",
    "Cheap iPhone 17, student price, today only",
    "𝐅𝐫𝐞𝐞 𝐜𝐫𝐲𝐩𝐭𝐨 𝐬𝐢𝐠𝐧𝐚𝐥𝐬 join now",
    "Come si calcola α se β è noto?",
    "Quanto vale αβ se α=2 e β=3?",
    "How much is αβ if α=2 and β=3?",
    "La resistenza è di 5 μΩ, giusto?",
    "Guаdagna subito 500€ al giorno da casa", // a Cyrillic "а"
    "https://t.me/hola_amigos_todos @muchas_gracias",
  ])("finds nothing to translate in %j", async (text) => {
    expect(await isForeign(text)).toBe(false)
  })
})

const SPANISH = "Hola a todos, alquilo una habitación en Milán"
const answer = (text: string, language = "es") =>
  Response.json([{ detectedLanguage: { language, score: 1 }, translations: [{ text, to: "en" }] }])

function translator(respond: () => Response | Promise<Response>, options: Partial<TranslatorOptions> = {}) {
  const send = vi.fn(async (_url: string, _init: RequestInit) => respond())
  const warn = vi.fn()
  const created = createTranslator({
    key: "synthetic-key",
    region: "westeurope",
    isOn: () => true,
    logger: { warn },
    fetch: send,
    ...options,
  })
  return { translate: created.translate, send, warn }
}

describe("the translator", () => {
  it("sends a foreign text in the body to Azure's Europe endpoint and answers in English", async () => {
    const { translate, send } = translator(() => answer("Hello everyone, I rent a room in Milan"))
    expect(await translate(SPANISH)).toEqual({ text: "Hello everyone, I rent a room in Milan", from: "es" })
    const [url, init] = send.mock.calls[0] ?? []
    expect(new URL(url ?? "").hostname).toBe("api-eur.cognitive.microsofttranslator.com")
    expect(new URL(url ?? "").searchParams.get("to")).toBe("en")
    expect(url).not.toContain("Hola")
    expect(JSON.parse(String(init?.body))).toEqual([{ Text: SPANISH }])
    expect(init?.headers).toMatchObject({
      "ocp-apim-subscription-key": "synthetic-key",
      "ocp-apim-subscription-region": "westeurope",
    })
  })

  it.each([
    ["the switch is off", { isOn: () => false }, SPANISH],
    ["there is no key", { key: undefined }, SPANISH],
    ["there is no region", { region: undefined }, SPANISH],
    ["the text is in Italian", {}, "Qualcuno ha gli appunti di ieri?"],
  ])("sends nothing when %s", async (_, options, text) => {
    const { translate, send } = translator(() => answer("Never"), options)
    expect(await translate(text)).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  it("accepts the tags that can be named, and only those", async () => {
    for (const tag of ["fr", "zh-Hans", "es-419", "mn-Mong"])
      expect((await translator(() => answer("Hi", tag)).translate(SPANISH))?.from).toBe(tag)
    for (const tag of ["", "fr-US-US", "fr-Latn-Latn", "en-x-a"])
      expect(await translator(() => answer("Hi", tag)).translate(SPANISH)).toBeNull()
  })

  it("counts the language check in the time it gives Azure", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout")
    const { translate, send } = translator(() => answer("Hello"))
    const translating = translate(SPANISH)
    expect(timeout).toHaveBeenCalledExactlyOnceWith(4_000)
    expect(send).not.toHaveBeenCalled()
    await translating
    expect(send.mock.calls[0]?.[1].signal).toBe(timeout.mock.results[0]?.value)
    timeout.mockRestore()
  })

  it("drops a translation from a language moderators read", async () => {
    expect(await translator(() => answer("Hi", "it")).translate(SPANISH)).toBeNull()
  })

  it("cuts a long translation to what a card keeps, without halving an emoji", async () => {
    const { translate } = translator(() => answer(`${"a".repeat(4095)}😀`))
    expect((await translate(SPANISH))?.text).toBe("a".repeat(4095))
  })

  it.each([
    ["a used-up quota", () => new Response(SPANISH, { status: 403 })],
    ["an unknown answer", () => Response.json([])],
    ["a language that is no tag", () => answer("Hi", "not a tag")],
    ["a network error", () => Promise.reject(new Error("connection refused"))],
  ])("answers null after %s, and never logs the text", async (_, respond) => {
    const { translate, warn } = translator(respond)
    expect(await translate(SPANISH)).toBeNull()
    expect(warn).toHaveBeenCalledOnce()
    expect(String(warn.mock.calls[0]?.[0].err)).not.toContain("Hola")
  })
})
