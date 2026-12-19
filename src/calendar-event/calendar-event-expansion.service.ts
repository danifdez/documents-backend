import { Injectable, BadRequestException } from '@nestjs/common';
import { RRule } from 'rrule';
import { CalendarEventEntity } from './calendar-event.entity';

export interface OccurrenceDescriptor {
  eventId: number;
  title: string;
  occurrenceStart: Date;
  occurrenceEnd: Date | null;
  alarmTriggerAt: Date | null;
  completed: boolean;
}

@Injectable()
export class CalendarEventExpansionService {
  expand(
    event: CalendarEventEntity,
    rangeStart: Date,
    rangeEnd: Date,
    tz?: string,
    completedOccurrences?: Set<string>,
  ): OccurrenceDescriptor[] {
    if (rangeEnd < rangeStart) return [];
    const durationMs = event.endDate
      ? new Date(event.endDate).getTime() - new Date(event.startDate).getTime()
      : null;
    const offsetMs = event.alarm ? event.alarm.offsetMinutes * 60_000 : null;

    const buildOccurrence = (start: Date): OccurrenceDescriptor => ({
      eventId: event.id,
      title: event.title,
      occurrenceStart: start,
      occurrenceEnd:
        durationMs !== null ? new Date(start.getTime() + durationMs) : null,
      alarmTriggerAt:
        offsetMs !== null ? new Date(start.getTime() + offsetMs) : null,
      completed: completedOccurrences?.has(start.toISOString()) ?? false,
    });

    if (!event.recurrenceRule) {
      const start = new Date(event.startDate);
      if (start >= rangeStart && start <= rangeEnd) {
        return [buildOccurrence(start)];
      }
      return [];
    }

    return this.occurrenceStarts(event, rangeStart, rangeEnd, tz).map(
      buildOccurrence,
    );
  }

  private applyUtcUntil(
    options: ReturnType<typeof RRule.parseString>,
    pattern: string,
    rangeEnd: Date,
  ): Date {
    // A UTC UNTIL is an inclusive instant, just like the query end.
    if (options.until && /(?:^|;)UNTIL=\d{8}T\d{6}Z(?:;|$)/i.test(pattern)) {
      if (options.until < rangeEnd) rangeEnd = options.until;
      delete options.until;
    }
    return rangeEnd;
  }

  private occurrenceStarts(
    event: CalendarEventEntity,
    rangeStart: Date,
    rangeEnd: Date,
    tz?: string,
  ): Date[] {
    let rule: RRule;
    let formatter: Intl.DateTimeFormat | undefined;
    try {
      const pattern = event.recurrenceRule.replace(/^RRULE:/, '');
      const options = RRule.parseString(pattern);
      const start = new Date(event.startDate);
      options.dtstart = start;
      if (tz) {
        // Keep rrule in floating local time. Its tzid conversion depends on
        // the host timezone, so only this service converts to and from UTC.
        formatter = new Intl.DateTimeFormat('en-US', {
          timeZone: tz,
          hourCycle: 'h23',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        options.dtstart = this.localTime(start, formatter);
        delete options.tzid;
        rangeEnd = this.applyUtcUntil(options, pattern, rangeEnd);
      }
      rule = new RRule(options);
    } catch (err: any) {
      throw new BadRequestException(
        `InvalidRecurrenceRule: ${err?.message ?? 'failed to parse RRULE'}`,
      );
    }

    if (!formatter) {
      return rule.between(rangeStart, rangeEnd, true);
    }
    if (rangeEnd < rangeStart) return [];

    // A clock change can put the same local hour on both sides of a
    // boundary. Include both offsets, then filter by the actual UTC instants.
    const startOffset = this.offsetAt(rangeStart, formatter);
    const previousOffset = this.offsetAt(this.dayBefore(rangeStart), formatter);
    const endOffset = this.offsetAt(rangeEnd, formatter);
    const from = new Date(
      rangeStart.getTime() + Math.min(startOffset, endOffset, previousOffset),
    );
    const to = new Date(rangeEnd.getTime() + Math.max(startOffset, endOffset));
    const starts = rule.between(from, to, true);
    // A shifted occurrence can coincide with the next scheduled alarm.
    const instants = new Set<number>();
    for (const local of starts) {
      const start =
        local.getTime() === rule.options.dtstart.getTime()
          ? new Date(event.startDate)
          : this.toUtc(local, formatter);
      if (start >= rangeStart && start <= rangeEnd) {
        instants.add(start.getTime());
      }
    }
    return [...instants].sort((a, b) => a - b).map((time) => new Date(time));
  }

  private localTime(date: Date, formatter: Intl.DateTimeFormat): Date {
    const parts: Record<string, number> = {};
    for (const { type, value } of formatter.formatToParts(date)) {
      if (type !== 'literal') parts[type] = Number(value);
    }
    return new Date(
      Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second,
        date.getUTCMilliseconds(),
      ),
    );
  }

  private offsetAt(date: Date, formatter: Intl.DateTimeFormat): number {
    return this.localTime(date, formatter).getTime() - date.getTime();
  }

  private dayBefore(date: Date): Date {
    return new Date(date.getTime() - 24 * 60 * 60_000);
  }

  private toUtc(local: Date, formatter: Intl.DateTimeFormat): Date {
    // Start with the earlier offset so a repeated wall time occurs once,
    // at its first instant. Recheck the offset at the event itself.
    const wall = local.getTime();
    const offset = this.offsetAt(this.dayBefore(local), formatter);
    const candidate = new Date(wall - offset);
    const actualOffset = this.offsetAt(candidate, formatter);
    if (actualOffset === offset) return candidate;
    const adjusted = new Date(wall - actualOffset);
    // A skipped local time moves forward by the size of the clock change.
    return this.offsetAt(adjusted, formatter) === actualOffset
      ? adjusted
      : candidate;
  }
}
