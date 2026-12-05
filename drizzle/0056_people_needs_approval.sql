ALTER TABLE "people_assignments" DROP CONSTRAINT "people_assignments_status_check";--> statement-breakpoint
ALTER TABLE "people_role_commands" DROP CONSTRAINT "people_role_commands_purpose_check";--> statement-breakpoint
ALTER TABLE "people_assignments" ADD CONSTRAINT "people_assignments_status_check" CHECK ("people_assignments"."status" in ('pending', 'sent', 'needs_approval', 'applied', 'refused'));--> statement-breakpoint
ALTER TABLE "people_role_commands" ADD CONSTRAINT "people_role_commands_purpose_check" CHECK ("people_role_commands"."purpose" in ('roles', 'grant', 'unlink'));