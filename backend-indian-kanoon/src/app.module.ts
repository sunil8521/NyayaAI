import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '@thallesp/nestjs-better-auth';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { UserModule } from './user/user.module';
import { auth } from './auth';
import { ChatModule } from './chat/chat.module';
import { LanggraphModule } from './langgraph/langgraph.module';
import { IndianKanoonModule } from './indian-kanoon/indian-kanoon.module';
import { SearxngModule } from './searxng/searxng.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),

    // Mongoose connection (MongoDB for auth, chat history & LangGraph checkpointer)
    MongooseModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        uri: configService.get<string>('MONGODB_URI'),
        onConnectionCreate: () => {
          console.log('✅ MongoDB connected successfully');
        },
        serverSelectionTimeoutMS: 5000,
      }),
    }),

    // Better Auth — handles all /api/auth/* routes + global AuthGuard
    AuthModule.forRoot({
      auth,
      bodyParser: {
        json: { limit: '5mb' },
        urlencoded: { limit: '5mb', extended: true },
      },
    }),

    // Active Feature modules (Indian Kanoon API + SearXNG Official Portals)
    UserModule,
    ChatModule,
    IndianKanoonModule,
    SearxngModule,
    LanggraphModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
