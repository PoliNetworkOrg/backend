ALTER TABLE "web_acknowledgement_groups" ADD COLUMN "title_en" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "web_acknowledgements" ADD COLUMN "detail_en" text;--> statement-breakpoint
ALTER TABLE "web_freshman_cards" ADD COLUMN "title_en" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "web_freshman_cards" ADD COLUMN "description_en" text DEFAULT '' NOT NULL;
--> statement-breakpoint
-- English for the cards migration 0026 created, on the cards still showing its Italian text: edited ones are left for
-- their editors to translate.
UPDATE "web_freshman_cards" AS "card"
SET "title_en" = "default"."title_en", "description_en" = "default"."description_en"
FROM (VALUES
	('featured-1', 'Graduatorie', 'Risultati storici e soglie di accesso per i vari corsi di laurea.', 'Rankings', 'Past results and admission thresholds for each degree programme.'),
	('featured-2', 'Progetto TOL', 'Informazioni sul test di ingresso (TOL) e su come prepararsi al meglio.', 'TOL Project', 'About the admission test (TOL) and how best to prepare for it.'),
	('guides-1', 'Guida della matricola', 'Dalla prima iscrizione alla vita in campus: il manuale completo per ogni nuovo studente.', 'Freshman guide', 'From enrolment to campus life: the complete handbook for every new student.'),
	('guides-2', 'Mappa Microonde', 'Dove scaldare il pranzo nei vari campus.', 'Microwave map', 'Where to heat up lunch on each campus.'),
	('guides-3', 'Corsi a Scelta', 'Consigli su come comporre il Piano di Studi.', 'Elective courses', 'Tips on putting together your study plan.'),
	('guides-4', 'News', 'Le ultime novità dagli studenti del Politecnico.', 'News', 'The latest news from Politecnico students.'),
	('guides-5', 'Borsa di Studio', 'Requisiti e scadenze per le agevolazioni.', 'Scholarships', 'Requirements and deadlines for financial support.'),
	('materials-1', 'Materiali', 'Il più grande archivio didattico creato dagli studenti per gli studenti del Politecnico di Milano. Migliaia di appunti e temi d’esame.', 'Materials', 'The largest study archive made by students for students of the Politecnico di Milano. Thousands of notes and past exams.'),
	('tools-1', 'Sync Orario', '', 'Timetable Sync', ''),
	('tools-2', 'WeBeep Sync', '', 'WeBeep Sync', ''),
	('telegram-1', 'Generale', '', 'General', ''),
	('telegram-2', 'Matricole', '', 'Freshmen', ''),
	('telegram-3', 'Ripetizioni', '', 'Tutoring', ''),
	('telegram-4', 'PoliBook', '', 'PoliBook', ''),
	('telegram-5', 'DSU', '', 'DSU', ''),
	('telegram-6', 'Mercatino', '', 'Marketplace', ''),
	('telegram-7', 'Case', '', 'Housing', ''),
	('telegram-8', 'Consigli PC', '', 'PC advice', '')
) AS "default" ("id", "title", "description", "title_en", "description_en")
WHERE "card"."id" = "default"."id"
	AND "card"."title" = "default"."title"
	AND "card"."description" = "default"."description";
