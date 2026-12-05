ALTER TABLE "web_acknowledgement_groups" ADD COLUMN "title_en" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "web_acknowledgements" ADD COLUMN "detail_en" text;--> statement-breakpoint
ALTER TABLE "web_freshman_cards" ADD COLUMN "title_en" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "web_freshman_cards" ADD COLUMN "description_en" text DEFAULT '' NOT NULL;--> statement-breakpoint
-- English for the cards migration 0026 created, on the cards still showing its Italian text, matched by that text since
-- moveCard carries a card's text to another slot: edited ones are left for their editors to translate.
UPDATE "web_freshman_cards" AS "card"
SET "title_en" = "default"."title_en", "description_en" = "default"."description_en"
FROM (VALUES
	('Graduatorie', 'Risultati storici e soglie di accesso per i vari corsi di laurea.', 'Rankings', 'Past results and admission thresholds for each degree programme.'),
	('Progetto TOL', 'Informazioni sul test di ingresso (TOL) e su come prepararsi al meglio.', 'TOL Project', 'About the admission test (TOL) and how best to prepare for it.'),
	('Guida della matricola', 'Dalla prima iscrizione alla vita in campus: il manuale completo per ogni nuovo studente.', 'Freshman guide', 'From enrolment to campus life: the complete handbook for every new student.'),
	('Mappa Microonde', 'Dove scaldare il pranzo nei vari campus.', 'Microwave map', 'Where to heat up lunch on each campus.'),
	('Corsi a Scelta', 'Consigli su come comporre il Piano di Studi.', 'Elective courses', 'Tips on putting together your study plan.'),
	('News', 'Le ultime novità dagli studenti del Politecnico.', 'News', 'The latest news from Politecnico students.'),
	('Borsa di Studio', 'Requisiti e scadenze per le agevolazioni.', 'Scholarships', 'Requirements and deadlines for financial support.'),
	('Materiali', 'Il più grande archivio didattico creato dagli studenti per gli studenti del Politecnico di Milano. Migliaia di appunti e temi d’esame.', 'Materials', 'The largest study archive made by students for students of the Politecnico di Milano. Thousands of notes and past exams.'),
	('Sync Orario', '', 'Timetable Sync', ''),
	('WeBeep Sync', '', 'WeBeep Sync', ''),
	('Generale', '', 'General', ''),
	('Matricole', '', 'Freshmen', ''),
	('Ripetizioni', '', 'Tutoring', ''),
	('PoliBook', '', 'PoliBook', ''),
	('DSU', '', 'DSU', ''),
	('Mercatino', '', 'Marketplace', ''),
	('Case', '', 'Housing', ''),
	('Consigli PC', '', 'PC advice', '')
) AS "default" ("title", "description", "title_en", "description_en")
WHERE "card"."title" = "default"."title"
	AND "card"."description" = "default"."description";
