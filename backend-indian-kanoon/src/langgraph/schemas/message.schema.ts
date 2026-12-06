import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type MessageDocument = Message & Document;

export type MessageRole = 'user' | 'ai' | 'system' | 'assistant';

export type LegalStatus = 'ANSWERED' | 'NO_EVIDENCE' | 'INSUFFICIENT_EVIDENCE' | 'OUT_OF_SCOPE';

@Schema({ timestamps: true })
export class Message {
  @Prop({ required: true, index: true })
  threadId: string;

  @Prop({ required: true, enum: ['user', 'ai', 'system', 'assistant'] })
  role: MessageRole;

  @Prop({ required: true })
  content: string;

  /** Structured response classification */
  @Prop({
    type: String,
    enum: ['ANSWERED', 'NO_EVIDENCE', 'INSUFFICIENT_EVIDENCE', 'OUT_OF_SCOPE'],
  })
  status?: LegalStatus;

  /** Structured legal key holdings returned by the model */
  @Prop({ type: [String] })
  keyHoldings?: string[];

  /** Verified Indian Kanoon sources cited by the AI */
  @Prop({ type: [Object] })
  sources?: Array<{
    docId: string;
    caseTitle: string;
    court?: string;
    citation?: string;
    caseNumber?: string;
    decisionDate?: string;
    documentType?: string;
    numCites?: number;
    numCitedBy?: number;
    excerpt?: string;
    webViewLink?: string;
  }>;
}

export const MessageSchema = SchemaFactory.createForClass(Message);
