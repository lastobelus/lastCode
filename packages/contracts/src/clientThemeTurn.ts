import * as Schema from "effect/Schema";

export const ClientThemeViewId = Schema.String.check(Schema.isUUID(4));
