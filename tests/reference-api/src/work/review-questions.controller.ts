import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ReviewAnswerSeen,
  ReviewQuestionAnswer,
  ReviewQuestionCreate,
  ReviewQuestionRedirect,
  ReviewQuestionReturn,
  ReviewQuestionWithdraw,
} from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { ReviewQuestionsService } from './review-questions.service.js';
import type { Ctx } from './work.service.js';

/** ADR-0163: a reviewer's question to a teammate about one cited record of a task in review. */
@Controller('v1')
export class ReviewQuestionsController {
  constructor(@Inject(ReviewQuestionsService) private readonly questions: ReviewQuestionsService) {}

  private ctx(req: AppRequest): Ctx {
    return {
      scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      correlationId: req.correlationId,
    };
  }

  @Get('tasks/:taskId/review-questions')
  @RequireAction('project.read')
  list(@Req() req: AppRequest, @Param('taskId') id: string) {
    return this.questions.list(this.ctx(req), requireTenant(req).role, uuidParam('taskId', id));
  }

  @Post('tasks/:taskId/review-questions')
  @HttpCode(201)
  @RequireAction('task.review')
  ask(@Req() req: AppRequest, @Param('taskId') id: string, @Body() body: unknown) {
    return this.questions.ask(
      this.ctx(req),
      requireTenant(req).role,
      uuidParam('taskId', id),
      parse(ReviewQuestionCreate, body),
    );
  }

  @Post('review-questions/:questionId/answer')
  @HttpCode(200)
  @RequireAction('task.write')
  answer(@Req() req: AppRequest, @Param('questionId') id: string, @Body() body: unknown) {
    return this.questions.answer(
      this.ctx(req),
      requireTenant(req).role,
      uuidParam('questionId', id),
      parse(ReviewQuestionAnswer, body),
    );
  }

  @Post('review-questions/:questionId/withdrawal')
  @HttpCode(200)
  @RequireAction('task.review')
  withdraw(@Req() req: AppRequest, @Param('questionId') id: string, @Body() body: unknown) {
    parse(ReviewQuestionWithdraw, body ?? {});
    return this.questions.withdraw(this.ctx(req), uuidParam('questionId', id));
  }

  /** ADR-0172: ask a stranded question of another teammate (the original is withdrawn). */
  @Post('review-questions/:questionId/redirection')
  @HttpCode(201)
  @RequireAction('task.review')
  redirect(@Req() req: AppRequest, @Param('questionId') id: string, @Body() body: unknown) {
    return this.questions.redirect(
      this.ctx(req),
      requireTenant(req).role,
      uuidParam('questionId', id),
      parse(ReviewQuestionRedirect, body),
    );
  }

  /** ADR-0178: the teammate asked returns the question to its reviewer, with a short reason. */
  @Post('review-questions/:questionId/return')
  @HttpCode(200)
  @RequireAction('task.write')
  returnToReviewer(@Req() req: AppRequest, @Param('questionId') id: string, @Body() body: unknown) {
    return this.questions.returnToReviewer(
      this.ctx(req),
      requireTenant(req).role,
      uuidParam('questionId', id),
      parse(ReviewQuestionReturn, body),
    );
  }

  /** ADR-0172: the reviewer marks an answer to their question seen, for themselves only. */
  @Post('review-questions/:questionId/answer-seen')
  @HttpCode(200)
  @RequireAction('task.review')
  answerSeen(@Req() req: AppRequest, @Param('questionId') id: string, @Body() body: unknown) {
    parse(ReviewAnswerSeen, body ?? {});
    return this.questions.markAnswerSeen(
      this.ctx(req),
      requireTenant(req).role,
      uuidParam('questionId', id),
    );
  }
}
