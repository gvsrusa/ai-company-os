SELECT id::text,version,name,instructions,status,worker_pool_id::text,model_routes,allowed_tools
FROM agents WHERE id=$1::text::uuid AND company_id=$2::text::uuid
