import { useEffect, useRef, useState } from 'react';
import './command-guide.css';

const commandGroups = [
  {
    title: 'Marcar serviço extra',
    description: 'Escolha o dia e o turno. Se informar só o dia, o pedido vale por 24 horas.',
    examples: [
      ['Para mim', '/marcar dia 20 noite'],
      ['Para outro militar', '@Escalante marque @Militar1 dia 20 24h'],
      ['Para dois militares', '@Escalante escalar @Militar1 hoje dia e @Militar2 noite'],
      ['No próximo mês', '/marcar dia 20 dia no mês que vem'],
      ['Lista de dias e turnos', '@Escalante lançar os dias:\n24h: 1, 8, 14\n12h noite: 3, 4, 11']
    ]
  },
  {
    title: 'Extra escalado pelo coronel',
    description: 'O nome aparece em azul com “(escalado pelo TC Edênio)” no painel e no PDF. Se o extra já existir, a indicação fica na observação da mesma vaga.',
    examples: [
      ['Forma curta', '@Escalante TC Edênio @Militar1 dia 25'],
      ['Outra forma curta', '@Escalante Ten Cel Edenio @Militar1 dia 25 noite'],
      ['Com barra', '/coronel Edênio @Militar1 dia 25 dia'],
      ['Um turno', '@Escalante escalado pelo TC Edênio @Militar1 dia 25 dia'],
      ['Dia completo', '@Escalante colocado pelo coronel Edênio @Militar1 dia 25'],
      ['Por ordem do coronel', '@Escalante por ordem do TC Edênio @Militar1 dia 25 noite'],
      ['Indicação no fim', '@Escalante marque @Militar1 dia 25 noite (TC Edênio)'],
      ['Em outro mês', '/escalado pelo TC Edênio @Militar1 dia 25 no mês que vem']
    ]
  },
  {
    title: 'Retirar, excluir ou cancelar extra',
    description: 'Sem marcar outro militar, o bot retira seu próprio extra. Se informar só o dia, retira os extras dos dois turnos daquela data.',
    examples: [
      ['Modelo para retirar', '@Escalante retirar @Militar1 dia 19 noite'],
      ['Excluir o dia completo', '@Escalante excluir @Militar1 dia 19 24h'],
      ['Tirar em outro mês', '@Escalante tirar @Militar1 dia 19 noite no mês que vem'],
      ['Remover um turno', '@Escalante remover @Militar1 dia 19 dia'],
      ['Apagar os extras do dia', '@Escalante apagar @Militar1 dia 19'],
      ['Desmarcar meu extra', '@Escalante desmarcar meu serviço dia 19 noite'],
      ['Cancelar pelo código do horário', '/cancelar 125']
    ]
  },
  {
    title: 'Banco de horas',
    description: 'O resumo soma 12h por extra confirmado no mês. Em Efetivo, edite o militar para definir se ele aparece no banco de horas do WhatsApp.',
    examples: [
      ['Todos os militares', '/banco-de-horas'],
      ['Outra forma de pedir todos', '@Escalante mostrar banco de horas de todos'],
      ['Um militar', '/horas @Militar1'],
      ['Somente os militares marcados', '@Escalante mostrar banco de horas @Militar1 @Militar2'],
      ['Horas do mês que vem', '/horas próximo mês'],
      ['Militares marcados em outro mês', '/horas @Militar1 @Militar2 mês 11']
    ]
  },
  {
    title: 'Consultar escala, vagas ou marcações',
    description: 'Sem informar o mês, a consulta usa a escala selecionada no WhatsApp.',
    examples: [
      ['PDF da escala', '/escala'],
      ['PDF do mês que vem', '/escala próximo mês'],
      ['Vagas de um mês', '/vagas mês 11'],
      ['Minhas marcações', '/minhas'],
      ['Meses gerados', '/meses'],
      ['Minha situação e autorização', '/status']
    ]
  },
  {
    title: 'Trocar ou remanejar extras',
    description: 'Informe um turno para cada horário envolvido na troca.',
    examples: [
      ['Trocar o militar no mesmo horário', '@Escalante troque @Militar1 dia 17 noite por @Militar2'],
      ['Trocar dois horários', '@Escalante troque @Militar1 dia 17 noite com @Militar2 dia 20 dia'],
      ['Assumir o serviço', '@Escalante troque @Militar1 dia 17 noite por mim'],
      ['Mover o mesmo militar', '@Escalante remaneje @Militar1 dia 17 noite para dia 20 dia']
    ]
  },
  {
    title: 'Permuta, atestado e observações',
    description: 'A observação aparece ao lado do nome num serviço existente. O comando justificar vale para serviços ordinários.',
    examples: [
      ['Anotar uma permuta', '@Escalante permuta @Militar1 dia 28 noite por (Sgt Nome)'],
      ['Registrar atestado', '/atestado @Militar1 dia 28'],
      ['Registrar dispensa', '/dispensado @Militar1 dia 28 noite'],
      ['Justificar um ordinário', '/justificar @Militar1 hoje dia (LICENÇA)']
    ]
  },
  {
    title: 'Cronograma e fila',
    description: 'O início e o encerramento da fila exigem um administrador configurado no painel WhatsApp.',
    examples: [
      ['Consultar ordem e prazos', '/cronograma'],
      ['Iniciar pelo cronograma salvo', '/iniciar marcação'],
      ['Iniciar para outro mês', '/iniciar marcação próximo mês'],
      ['Iniciar com uma data e coluna', '/iniciar cronograma dia 25 2ª coluna'],
      ['Passar minha vez', '/passo a vez'],
      ['Encerrar a fila', '/parar cronograma']
    ]
  },
  {
    title: 'Abrir ou fechar colunas',
    description: 'Comandos para administradores configurados no painel WhatsApp. Ao fechar uma coluna ocupada, confira o aviso antes de confirmar.',
    examples: [
      ['Abrir no mês inteiro', '/abrir 5ª coluna'],
      ['Abrir nos dias escolhidos', '@Escalante abrir quinta coluna dias 17 e 18'],
      ['Abrir com exceções', '@Escalante abrir 4ª coluna no próximo mês exceto dia 17'],
      ['Fechar em uma data', '@Escalante fechar 5ª coluna dia 18']
    ]
  },
  {
    title: 'Alterar situação do militar',
    description: 'Comandos para administradores do grupo. As férias pelo WhatsApp retiram os ordinários da escala selecionada. Férias e licença permitem extras.',
    examples: [
      ['Colocar de férias', '/ferias @Militar1'],
      ['Colocar de licença', '/licenca @Militar1'],
      ['Registrar afastamento', '/afastado @Militar1'],
      ['Voltar ao serviço ativo', '/ativo @Militar1'],
      ['Desativar cadastro', '/desativado @Militar1']
    ]
  },
  {
    title: 'Gerar ou selecionar mês',
    description: 'Comandos para administradores configurados no painel WhatsApp. Para gerar ou regerar, o mesmo administrador responde SIM ao aviso do bot.',
    examples: [
      ['Pedir geração do próximo mês', '/gerar-proximo-mes'],
      ['Selecionar o mês para o bot', '/escala zap próximo mês']
    ]
  },
  {
    title: 'Desfazer uma alteração',
    description: 'Desfaz sua última alteração naquele grupo quando o estado atual permite restaurá-la.',
    examples: [
      ['Desfazer', '/desfazer'],
      ['Última forma', '@Escalante última forma']
    ]
  }
];

function CommandExample({ label, command }) {
  const example = useRef(null);
  const feedbackTimer = useRef(null);
  const [status, setStatus] = useState('');
  const copied = status === 'copied';

  useEffect(() => () => window.clearTimeout(feedbackTimer.current), []);

  async function copyCommand() {
    window.clearTimeout(feedbackTimer.current);
    try {
      await navigator.clipboard.writeText(command);
      setStatus('copied');
      feedbackTimer.current = window.setTimeout(() => setStatus(''), 2500);
    } catch {
      if (!example.current) return;
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(example.current);
      selection?.removeAllRanges();
      selection?.addRange(range);
      setStatus('selected');
    }
  }

  return <li className="command-example">
    <strong>{label}</strong>
    <code ref={example}>{command}</code>
    <button type="button" className={`command-copy-button${copied ? ' is-copied' : ''}`}
      aria-label={copied ? 'Comando copiado' : `Copiar “${label}”`} onClick={copyCommand}>
      <span className="command-copy-icon" aria-hidden="true" />
      {copied ? 'Copiado' : 'Copiar'}
    </button>
    <small className={status === 'selected' ? 'command-copy-hint' : 'command-copy-announcement'} role="status">
      {copied ? 'Modelo copiado.' : status === 'selected' ? 'Texto selecionado. Copie pelo menu do dispositivo.' : ''}
    </small>
  </li>;
}

export default function CommandGuide() {
  return <div className="command-page">
    <header className="command-header">
      <h1>Comandos do WhatsApp</h1>
      <p>Escolha uma categoria e copie o modelo que você quer usar.</p>
    </header>
    <p className="command-guide-tip"><kbd>@</kbd><span>Ao colar no WhatsApp, selecione os contatos com <strong>@</strong> e ajuste a data e o turno.</span></p>
    <section className="command-guide" aria-label="Tipos de comando">
      {commandGroups.map(({ title, description, examples }) => <details key={title} className="command-group">
        <summary><span>{title}</span><span className="command-chevron" aria-hidden="true" /></summary>
        <div className="command-group-body">
          <p>{description}</p>
          <ul>{examples.map(([label, command]) => <CommandExample key={command} label={label} command={command} />)}</ul>
        </div>
      </details>)}
    </section>
  </div>;
}
