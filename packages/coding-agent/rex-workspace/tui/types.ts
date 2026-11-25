export type Style = "text" | "muted" | "accent" | "selected" | "error" | "good" | "heading" | "project";
export interface Row {
	text: string;
	style: Style;
	detail?: { start: number; style: Style };
	spans?: readonly { text: string; style: Style; surface?: "add" | "remove" }[];
}
export type Action = { type: string; id?: string; key?: string; message?: string };
