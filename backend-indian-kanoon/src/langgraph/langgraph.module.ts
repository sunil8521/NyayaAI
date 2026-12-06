import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { LanggraphController } from './langgraph.controller';
import { ToolsService } from './tools.service';
import { WorkflowService } from './workflow.service';
import { ChatModule } from '../chat/chat.module';
import { Chat, ChatSchema } from './schemas/chat.schema';
import { Message, MessageSchema } from './schemas/message.schema';
import { RagLog, RagLogSchema } from './schemas/rag-log.schema';
import { IndianKanoonModule } from '../indian-kanoon/indian-kanoon.module';
import { SearxngModule } from '../searxng/searxng.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Chat.name, schema: ChatSchema },
      { name: Message.name, schema: MessageSchema },
      { name: RagLog.name, schema: RagLogSchema },
    ]),
    ChatModule,
    IndianKanoonModule,
    SearxngModule,
  ],
  controllers: [LanggraphController],
  providers: [ToolsService, WorkflowService],
  exports: [WorkflowService],
})
export class LanggraphModule {}
