import { IsNumber, IsString, MaxLength, Min } from 'class-validator';

export class CorrectTranscriptDto {
  @IsNumber()
  @Min(0)
  start: number;

  @IsString()
  expected: string;

  @IsString()
  @MaxLength(10000)
  text: string;
}
