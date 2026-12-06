import { Global, Module } from '@nestjs/common';
import { SearxngService } from './searxng.service';

@Global()
@Module({
  providers: [SearxngService],
  exports: [SearxngService],
})
export class SearxngModule {}
