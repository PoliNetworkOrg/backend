import { DB } from "@/db"
import { createFavoritesService } from "./service"

export const favorites = createFavoritesService(DB)
