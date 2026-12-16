import { createContext, useContext } from "react";

/**
 * Whose conversation it is, to a reader who isn't them: their name, null once they left. Undefined to its person, for
 * whom every card and line says "you".
 */
export const ConversationPerson = createContext<string | null | undefined>(undefined);
export const useConversationPerson = () => useContext(ConversationPerson);
