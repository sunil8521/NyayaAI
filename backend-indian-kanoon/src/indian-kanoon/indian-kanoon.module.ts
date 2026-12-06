import { Global, Module } from '@nestjs/common';
import { IndianKanoonService } from './indian-kanoon.service';

@Global()
@Module({
  providers: [IndianKanoonService],
  exports: [IndianKanoonService],
})
export class IndianKanoonModule {}
