export type ReportLocale = 'en' | 'ne';

export type ReportTranslations = Record<string, string>;

/** The UI sends `en`/`ne`; anything else falls back to English. */
export const normalizeLocale = (value?: string | null): ReportLocale =>
  String(value ?? '')
    .toLowerCase()
    .startsWith('ne')
    ? 'ne'
    : 'en';

const DEVANAGARI_DIGITS = '०१२३४५६७८९';
const MAX_TRANSLATIONS = 10000;
const MAX_KEY_LENGTH = 200;
const MAX_VALUE_LENGTH = 500;

/** Convert ASCII digits to Devanagari; existing Devanagari digits stay put. */
export const localizeDigits = (value: string): string =>
  value.replace(/[0-9]/g, (digit) => DEVANAGARI_DIGITS[Number(digit)]);

/** Render any number the way the file's locale reads it. */
export const reportNumber = (
  value: number | string | undefined | null,
  locale: ReportLocale
): string => {
  const text = String(value ?? '');
  return locale === 'ne' ? localizeDigits(text) : text;
};

/**
 * Drop malformed/oversized entries from an untrusted wire payload. Bad values
 * simply fall back to the English source, so a partial map is still usable.
 */
export const normalizeTranslations = (value: unknown): ReportTranslations => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: ReportTranslations = {};
  for (const [key, translated] of Object.entries(value)) {
    if (Object.keys(result).length >= MAX_TRANSLATIONS) break;
    if (
      typeof key !== 'string' ||
      key.length > MAX_KEY_LENGTH ||
      typeof translated !== 'string' ||
      translated.length > MAX_VALUE_LENGTH
    ) {
      continue;
    }
    result[key] = translated;
  }
  return result;
};

/** Translate one label; digits in dynamic labels follow the file's locale. */
export const reportText = (
  text: string | number | undefined | null,
  locale: ReportLocale,
  translations: ReportTranslations = {}
): string => {
  const value = String(text ?? '');
  if (locale === 'en' || !value) return value;
  return localizeDigits(translations[value] ?? value);
};

/** "Page 2 of 5" / "पृष्ठ २ / ५" — digits follow the file locale. */
export const reportPageLabel = (
  page: number,
  total: number,
  locale: ReportLocale
): string =>
  locale === 'ne'
    ? `पृष्ठ ${reportNumber(page, locale)} / ${reportNumber(total, locale)}`
    : `Page ${page} of ${total}`;

/**
 * Chart colours are keyed by a few fixed English labels. Find the English key
 * behind a translated label instead of keeping a second, hard-coded map.
 */
export const canonicalLabel = (
  label: string,
  translations: ReportTranslations,
  englishKeys: readonly string[]
): string => englishKeys.find((key) => translations[key] === label) ?? label;

/** Bound helpers so builders don't repeat the translations argument. */
export const createReportFormatter = (
  translations: ReportTranslations = {}
) => ({
  text: (
    value: string | number | undefined | null,
    locale: ReportLocale
  ): string => reportText(value, locale, translations),
  number: (
    value: number | string | undefined | null,
    locale: ReportLocale
  ): string => reportNumber(value, locale),
  page: (page: number, total: number, locale: ReportLocale): string =>
    reportPageLabel(page, total, locale),
  canonical: (
    label: string,
    locale: ReportLocale,
    englishKeys: readonly string[]
  ): string => canonicalLabel(label, translations, englishKeys),
});
