import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Html,
  Preview,
  pixelBasedPreset,
  Section,
  Tailwind,
  Text,
} from "@react-email/components"
import { Footer } from "../components/footer"
import { Logo } from "../components/logo"
import type { EmailTemplate } from "../types"

/** An association portal email: an invitation to represent an association, or news on a request. */
export type AssociationUpdateProps = {
  subject: string
  /** Paragraphs, one per line. */
  text: string
  action?: { label: string; url: string }
}

const AssociationUpdateEmail: EmailTemplate<AssociationUpdateProps> = ({ subject, text, action }) => (
  <Html lang="it">
    <Tailwind config={{ presets: [pixelBasedPreset] }}>
      <Head />
      <Preview>{subject}</Preview>
      <Body className="m-0 bg-white p-0 font-sans text-base leading-normal">
        <Logo />
        <Container className="mx-auto bg-white px-5 max-w-[520px]">
          <Heading className="m-0 text-center text-2xl font-bold leading-8">{subject}</Heading>
          <Section className="py-6">
            {text
              .split("\n")
              .filter((line) => line.trim())
              .map((line) => (
                <Text key={line}>{line}</Text>
              ))}
            {action && (
              <Section className="py-2 text-center">
                <Button
                  href={action.url}
                  className="rounded-full bg-[#49a0ff] px-6 py-3 text-base font-medium text-[#020617] no-underline"
                >
                  {action.label}
                </Button>
                <Text className="text-sm text-slate-500 break-all">{action.url}</Text>
              </Section>
            )}
          </Section>
        </Container>
        <Footer>Notifica automatica del portale associazioni di PoliNetwork.</Footer>
      </Body>
    </Tailwind>
  </Html>
)

AssociationUpdateEmail.PreviewProps = {
  subject: "Invito — Associazione Esempio",
  text: "Sei stato invitato come referente di Associazione Esempio.\nAccedi con il tuo account Google: PoliNetwork approverà poi il collegamento. L'invito scade fra 14 giorni.",
  action: { label: "Accetta l'invito", url: "https://admin.polinetwork.org/associations/invite?token=example" },
}

export default AssociationUpdateEmail
