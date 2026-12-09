export const EMAIL_HEADERS = {
  "fee-opening": "Quota associativa",
  "fee-reminder": "Promemoria quota associativa",
  "fee-confirmed": "Quota pagata",
  "fee-rejected": "Ricevuta non accettata",
  "people-invite": "Collega il tuo account",
  welcome: "Benvenuto in PoliNetwork APS",
  "member-number-changed": "Il tuo numero socio è cambiato",
  "signature-request": "È richiesta la tua firma",
  "request-update": "Firma rifiutata",
  "request-completed": "Tutte le firme sono state raccolte",
  "request-delivery-failed": "Il PDF firmato non è stato consegnato",
  "signed-document": "Documento firmato",
  "association-invite": "Invito come referente",
  "association-request-update": "Aggiornamento richiesta",
  "association-request-approved": "Richiesta approvata",
  "association-request-changes": "Integrazioni richieste",
  "association-request-rejected": "Richiesta respinta",
  "association-event-approved": "Evento approvato",
  "association-event-changes": "Modifiche richieste",
  "association-event-rejected": "Evento respinto",
  "association-event-update-rejected": "Modifiche respinte",
  "association-event-comment": "Nuovo commento",
  "association-event-cancelled": "Evento annullato",
  "association-event-deleted": "Evento eliminato",
} as const

export type EmailHeaderKind = keyof typeof EMAIL_HEADERS
export const headerCid = (kind: EmailHeaderKind) => `polinetwork-header-${kind}@polinetwork.org`
