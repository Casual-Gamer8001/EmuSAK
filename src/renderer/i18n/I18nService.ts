import en from "./en.json";
import { i18n } from "../app";

export type I18nKeys = keyof typeof en;

const useTranslation = () => ({
    t: (t: I18nKeys): string => i18n.t(t)
});

// The locale to write dates and numbers in, so they follow the app's language instead of Windows's. A few of the app's
// language codes aren't locale names: "br" and "se" would mean Breton and Northern Sami.
const LOCALE_NAMES: Partial<Record<string, string>> = { br: "pt-BR", se: "sv", zhcn: "zh-CN" };
export const appLocale = (): string => LOCALE_NAMES[i18n.language] ?? i18n.language ?? "en";

export default useTranslation;
