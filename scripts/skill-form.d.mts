export const hiddenForm: (text: string) => string;
export const liveForm: (text: string) => string;
export const isHiddenForm: (text: string) => boolean;
export const copySkill: (src: string, dst: string, form: "hide" | "live") => void;
