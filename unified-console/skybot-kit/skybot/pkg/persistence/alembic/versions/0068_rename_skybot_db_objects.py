"""Rename legacy database objects/RLS settings to the SkyBot names.

Revision ID: 0068_rename_skybot_db_objects
Revises: 0067_remove_think_runner_only

SQLite deployments never created these PostgreSQL-only objects (pgvector
tables, constraint names, RLS policies and the custom GUC setting), so the
migration is a no-op there. Existing PostgreSQL deployments are updated in
place; fresh PostgreSQL installs already create the new names via the edited
earlier migrations and this migration then does nothing.
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = '0068_rename_skybot_db_objects'
down_revision = '0067_remove_think_runner_only'
branch_labels = None
depends_on = None


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _regclass_exists(bind, relation: str) -> bool:
    return bind.execute(sa.text('SELECT to_regclass(:name)'), {'name': f'public.{relation}'}).scalar() is not None


def _rename_database_objects(bind, old: str, new: str) -> None:
    old_vector = f'{old}_vectors'
    new_vector = f'{new}_vectors'
    old_legacy = f'{old}_vectors_legacy_0013'
    new_legacy = f'{new}_vectors_legacy_0013'
    old_setting = f'{old}.workspace_uuid'
    new_setting = f'{new}.workspace_uuid'
    old_policy = f'{old}_workspace_isolation'
    new_policy = f'{new}_workspace_isolation'

    # Tables (including the pre-0013 legacy table name when present).
    for old_table, new_table in ((old_vector, new_vector), (old_legacy, new_legacy)):
        if _regclass_exists(bind, old_table) and not _regclass_exists(bind, new_table):
            bind.exec_driver_sql(
                f'ALTER TABLE public.{_quote_ident(old_table)} RENAME TO {_quote_ident(new_table)}'
            )

    # Constraints on/related to the renamed vector tables.
    constraints = bind.execute(
        sa.text(
            """
            SELECT n.nspname AS schema_name, c.relname AS table_name, con.conname AS constraint_name
            FROM pg_constraint con
            JOIN pg_class c ON c.oid = con.conrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE con.conname LIKE :pattern
            """
        ),
        {'pattern': f'%{old_vector}%'},
    ).mappings()
    for row in constraints:
        name = row['constraint_name']
        replacement = name.replace(old_vector, new_vector)
        if replacement != name:
            bind.exec_driver_sql(
                f'ALTER TABLE {_quote_ident(row["schema_name"])}.{_quote_ident(row["table_name"])} '
                f'RENAME CONSTRAINT {_quote_ident(name)} TO {_quote_ident(replacement)}'
            )

    # Indexes (including HNSW/vector indexes).
    indexes = bind.execute(
        sa.text(
            """
            SELECT n.nspname AS schema_name, c.relname AS index_name
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind = 'i' AND c.relname LIKE :pattern
            """
        ),
        {'pattern': f'%{old_vector}%'},
    ).mappings()
    for row in indexes:
        name = row['index_name']
        replacement = name.replace(old_vector, new_vector)
        if replacement != name:
            bind.exec_driver_sql(
                f'ALTER INDEX {_quote_ident(row["schema_name"])}.{_quote_ident(name)} '
                f'RENAME TO {_quote_ident(replacement)}'
            )

    # RLS policies: rename the isolation policy and rewrite every policy
    # expression that refers to the custom tenant GUC setting.
    policies = bind.execute(
        sa.text(
            """
            SELECT schemaname AS schema_name, tablename AS table_name, policyname, qual, with_check
            FROM pg_policies
            WHERE policyname = :old_policy
               OR qual LIKE :setting_pattern
               OR with_check LIKE :setting_pattern
            """
        ),
        {'old_policy': old_policy, 'setting_pattern': f'%{old_setting}%'},
    ).mappings()
    for row in policies:
        current_policy = row['policyname']
        target_policy = new_policy if current_policy == old_policy else current_policy
        table_ref = f'{_quote_ident(row["schema_name"])}.{_quote_ident(row["table_name"])}'
        if target_policy != current_policy:
            bind.exec_driver_sql(
                f'ALTER POLICY {_quote_ident(current_policy)} ON {table_ref} '
                f'RENAME TO {_quote_ident(target_policy)}'
            )
        for column, clause in (('qual', 'USING'), ('with_check', 'WITH CHECK')):
            expression = row[column]
            if not expression or old_setting not in expression:
                continue
            rewritten = expression.replace(old_setting, new_setting)
            bind.exec_driver_sql(
                f'ALTER POLICY {_quote_ident(target_policy)} ON {table_ref} {clause} ({rewritten})'
            )


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name != 'postgresql':
        return
    _rename_database_objects(bind, 'langbot', 'skybot')


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name != 'postgresql':
        return
    _rename_database_objects(bind, 'skybot', 'langbot')
