import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddReviewAndTranscript1794800000003 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE marks ADD COLUMN source_page integer CHECK (source_page > 0)',
    );
    await queryRunner.query(
      'ALTER TABLE resources ADD COLUMN transcript_segments jsonb',
    );
    await queryRunner.query(`ALTER TABLE comments
       ADD COLUMN parent_id integer REFERENCES comments(id) ON DELETE CASCADE,
       ADD COLUMN resolved_at timestamptz,
       ADD COLUMN source_page integer CHECK (source_page > 0),
       ADD COLUMN source_time double precision CHECK (source_time >= 0)`);
    await queryRunner.query(
      'CREATE INDEX comments_parent_idx ON comments(parent_id) WHERE parent_id IS NOT NULL',
    );
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE marks DROP COLUMN source_page');
    await queryRunner.query(
      'ALTER TABLE comments DROP COLUMN source_time, DROP COLUMN source_page, DROP COLUMN resolved_at, DROP COLUMN parent_id',
    );
    await queryRunner.query(
      'ALTER TABLE resources DROP COLUMN transcript_segments',
    );
  }
}
