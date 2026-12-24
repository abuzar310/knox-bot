import { cutText, type TextContext } from "@/app/dashboard/_lib/ai-text";
import { LocalTime } from "@/components/local-time";

/** a line of ZARU's with names, times and links into this server. What people typed stays text: React writes it, never as HTML */
export function DiscordText({ text, context }: { text: string; context: TextContext }) {
  return cutText(text, context).map((piece, i) => {
    switch (piece.kind) {
      case "name":
        // a name may be written from right to left; it must not turn the line around
        return <bdi key={i}>{piece.text}</bdi>;
      case "time":
        return <LocalTime key={i} iso={piece.iso} />;
      case "link":
        return (
          <a key={i} href={piece.href} target="_blank" rel="noreferrer">
            {piece.text}
          </a>
        );
      case "text":
        return piece.strong ? <strong key={i}>{piece.text}</strong> : <span key={i}>{piece.text}</span>;
    }
  });
}
