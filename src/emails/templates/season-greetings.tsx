import { Link } from "@react-email/components"
import { EmailLayout, linkStyle, MailText as Text } from "../components/email-layout"
import type { EmailTemplate } from "../types"

export const seasonGreetingsSubject = "Buone Feste da PoliNetwork"

/** Once a season, to the Soci group: one email for everyone, so it names nobody. */
const SeasonGreetingsEmail: EmailTemplate<Record<string, never>> = () => (
  <EmailLayout
    kind="season-greetings"
    preview="Gli auguri del Direttivo e del Collegio dei Probiviri"
    footer={
      <>
        Non rispondere a questa email: per qualsiasi cosa scrivi al Consiglio Direttivo a{" "}
        <Link href="mailto:direttivo@polinetwork.org" style={linkStyle}>
          direttivo@polinetwork.org
        </Link>
        .
      </>
    }
  >
    <Text>Care Socie e Cari Soci,</Text>
    <Text>
      in occasione delle festività, il Direttivo e il Collegio dei Probiviri di PoliNetwork desiderano rivolgervi i più
      sinceri auguri di <strong>Buone Feste</strong> e di un <strong>sereno anno nuovo</strong>.
    </Text>
    <Text>
      Grazie per la <strong>partecipazione</strong>, la <strong>collaborazione</strong> e l’<strong>impegno</strong> che
      contribuiscono ogni giorno a <strong>far crescere la nostra community</strong>.
    </Text>
    <Text>
      <strong>Il Direttivo e il Collegio dei Probiviri</strong>
    </Text>
  </EmailLayout>
)

SeasonGreetingsEmail.PreviewProps = {}

export default SeasonGreetingsEmail
