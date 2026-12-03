/** Trim prose at a sentence boundary when possible, without cutting a word. */
export function trimAtSentenceBoundary(text: string, maximumCharacters = 400): string {
  const truncatedText = text.slice(0, maximumCharacters);
  if (text.length <= maximumCharacters) return truncatedText;

  const sentenceEnd = Math.max(
    truncatedText.lastIndexOf('. '),
    truncatedText.lastIndexOf('! '),
    truncatedText.lastIndexOf('? '),
    truncatedText.lastIndexOf('। '),
  );
  if (sentenceEnd > maximumCharacters * 0.4) return truncatedText.slice(0, sentenceEnd + 1);

  const lastSpace = truncatedText.lastIndexOf(' ');
  return (
    (lastSpace > maximumCharacters * 0.5 ? truncatedText.slice(0, lastSpace) : truncatedText) + '…'
  );
}
