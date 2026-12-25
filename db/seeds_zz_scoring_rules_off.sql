-- 2026-12-25 rule review (docs/audit/rule_review.md): the old scoring rules are switched OFF, not deleted.
-- Runs after the other seeds (seeds_base_rules.sql re-inserts the BASE blocks). To bring one back: set deprecated_at = NULL
-- for it and remove it from this file. The atomic checks stay on: the screens still use them (e.g. the heavy-selling day warning).

UPDATE ref_trig_composite_mapping SET deprecated_at = now()
 WHERE deprecated_at IS NULL AND (composite_rule_code LIKE 'BASE-%' OR split_part(composite_rule_code, '-', 1) IN
       ('52','92','94','96','97','99','186','188','268','269','277','697','698','699','782','783','786','789','792','793',
        '857','858','859','887','888','889','897'));

UPDATE ref_trig_rule_group SET deprecated_at = now()
 WHERE deprecated_at IS NULL AND rule_group_code IN ('GROUP-BR','GROUP-BS','GROUP-BW','GROUP-SS','GROUP-STM','GROUP-SW');
