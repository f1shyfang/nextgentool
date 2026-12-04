import KnowledgeLibrary from "./knowledge-library";
import "./knowledge.css";

export const metadata = {
  title: "Source library | NextGen Ventures",
  description:
    "Documents and versioned research notes for your investment team.",
};

export default function KnowledgePage() {
  return <KnowledgeLibrary />;
}
