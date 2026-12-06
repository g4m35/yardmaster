import type { ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/arc/popover/popover';
import { GLOSSARY, type GlossaryWord } from '@/lib/glossary';
import styles from './Term.module.css';

/**
 * A technical word with its plain meaning one tap or key press away. The word stays a word in the sentence; the popover
 * opens on click, Enter or Space, closes on Escape and returns focus to the word.
 */
export function Term({ word, children }: { word: GlossaryWord; children?: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={styles.term}>{children ?? word}</button>
      </PopoverTrigger>
      <PopoverContent aria-label={`What ${word} means`}>
        <p className={styles.text}>{GLOSSARY[word]}</p>
      </PopoverContent>
    </Popover>
  );
}
