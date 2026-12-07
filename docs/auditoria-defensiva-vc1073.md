# Auditoria defensiva — VC 1.0.73

Base de revisão: `f5a9b8a28f2fd68b8bd65cd560f3e8ec715f9a48` (VC 1.0.72).

Este trabalho foi preparado somente em branch local, com dados sintéticos e integrações simuladas. Não inclui publicação, alteração de credenciais, migração de produção nem implementação da aba Tributação.

## Situação por item

1. **CSV bancário — corrigido.** Débito/crédito explícito prevalece sobre o módulo do valor; sinais contraditórios são rejeitados para conferência. Datas `DD/MM/AAAA` e `AAAA-MM-DD` são validadas em UTC sem converter o dia. A resposta informa linhas aceitas e rejeitadas, número, motivo e conteúdo resumido.
2. **Reimportação — parcialmente corrigido, com bloqueio estrutural documentado.** FITID/identificador bancário é escopado por banco e conta. Dentro de uma instância, a conferência é serializada; o lançamento e o ledger são gravados juntos por um único `spreadsheets.batchUpdate`. Entretanto, Google Sheets não oferece restrição `UNIQUE`, transação serializável nem compare-and-swap entre duas instâncias de servidor. Portanto, não é possível provar exclusão mútua global apenas com a infraestrutura atual.
3. **Fluxo de caixa — corrigido.** A rotina deixou de limpar a aba antes de escrever, valida a projeção, faz uma única substituição e mantém a versão anterior quando a escrita falha. A API devolve estado `stale` e aviso ao usuário.
4. **Edição concorrente — corrigido dentro das garantias do Sheets.** Atualização e exclusão localizam por ID estável e exigem a versão do conteúdo lido. Registro ausente, ID duplicado ou versão divergente resulta em conflito `409`; a posição da linha não é aceita como identidade.
5. **Sessões — corrigido.** Cada operação protegida relê o usuário vigente e compara versão, perfil e status. Troca de senha, mudança de perfil ou revogação invalida a sessão anterior. A senha atualizada só é confirmada após releitura e validação do novo hash. A credencial de bootstrap só é considerada se não existir usuário persistido com o mesmo nome.
6. **Notas fiscais — corrigido.** A chave fiscal é a identidade prioritária. Sem chave, a identidade combina documento do emissor, série, tipo e número. Identidade insuficiente fica ambígua e não é selecionada/fundida automaticamente.
7. **Leitura completa — corrigido.** Operações que dependem da base completa usam páginas de 5.000 linhas e apresentam aviso se atingirem o limite defensivo de 1.000.000 de linhas; totais parciais não são apresentados como definitivos.
8. **Uploads — corrigido no código e pendente de confirmação do ambiente.** Cliente e servidor compartilham os mesmos limites: extrato bancário 15 MB por arquivo/16 MB por requisição; documento fiscal 10 MB/12 MB. O repositório não contém configuração que permita comprovar o limite efetivo do proxy/hospedagem, portanto nenhuma suposição ou mudança de infraestrutura foi feita.

## Menor mudança para deduplicação global comprovável

Criar um armazenamento transacional para as importações bancárias com:

- tabela `bank_import_transactions`;
- chave única `(company_id, account_id, external_transaction_id)`;
- `idempotency_key` obrigatório por lote;
- transação única para inserir ledger e lançamento financeiro;
- `row_version` para edição otimista;
- fallback sem ID bancário armazenando fingerprint e um discriminador explícito, nunca eliminando automaticamente colisões legítimas de data e valor.

### Plano de implantação para revisão

1. Criar a tabela vazia e a restrição única, sem alterar leituras atuais.
2. Fazer backfill do ledger de importações em modo somente leitura e gerar relatório de colisões.
3. Ativar escrita espelhada por feature flag e comparar resultados.
4. Só depois da conferência, tornar o banco transacional a autoridade de idempotência.

### Reversão

Desativar a feature flag, voltar o importador para modo somente leitura no ledger do Sheets e manter a tabela criada para auditoria. Nenhuma exclusão de dados ou migração reversa deve ser executada automaticamente.

## Riscos restantes

- Sem o armazenamento transacional acima, duas funções de servidor em instâncias diferentes ainda podem atravessar simultaneamente a leitura do ledger antes de uma delas gravar.
- Google Sheets também não oferece compare-and-swap para a escrita final; a verificação de versão bloqueia conflitos detectados, mas não constitui uma transação serializável global.
- O limite real do ambiente de hospedagem precisa ser conferido no projeto implantado por quem possui acesso administrativo; este trabalho não acessou produção.
- Recuperação administrativa completa deve ser movida para um endpoint dedicado, auditado e com limitação distribuída de tentativas antes de ser habilitada como fluxo público.
