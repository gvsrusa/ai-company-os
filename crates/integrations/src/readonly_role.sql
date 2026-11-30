SELECT current_user AS u, current_database() AS d, r.rolsuper AS su, r.rolbypassrls AS bypass,
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r','p','v','m','f')
            AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_'
            AND (has_table_privilege(c.oid, 'INSERT') OR has_table_privilege(c.oid, 'UPDATE')
              OR has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE')))::int AS tables,
        (SELECT count(*) FROM pg_namespace n
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_'
            AND has_schema_privilege(n.oid, 'CREATE'))::int AS schemas,
        has_database_privilege(current_database(), 'CREATE') AS db,
        ARRAY(SELECT g FROM unnest(ARRAY['pg_read_server_files','pg_write_server_files','pg_execute_server_program']) g
               WHERE pg_has_role(current_user, g, 'MEMBER')) AS files
       FROM pg_roles r WHERE r.rolname = current_user
