import { Controller, Get } from '@nestjs/common';
import { Public } from '../identity/auth.guard.js';

@Controller('health')
export class HealthController {
  /** Liveness only: no dependencies, no internals (SAD §8.1). */
  @Public()
  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
