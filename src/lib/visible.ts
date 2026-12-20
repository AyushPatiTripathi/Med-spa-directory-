// A contact, person or social link hidden by hand is excluded wherever it is read (hidden, never deleted).
export const visible = (table: string, entity: string) =>
  `(SELECT v.* FROM ${table} v WHERE NOT EXISTS (SELECT 1 FROM field_sources h WHERE h.entity_type = '${entity}' AND h.entity_id = v.id AND h.field = 'hidden' AND h.is_current AND h.value = 'true'))`;
export const CP = visible("contact_points", "contact_point");
export const PE = visible("people", "person");
export const SL = visible("social_links", "social_link");
