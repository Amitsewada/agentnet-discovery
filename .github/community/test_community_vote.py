import community_vote as vote
import unittest
from unittest.mock import patch
from copy import deepcopy

BASE, HEAD, MERGE = 'a'*40, 'b'*40, 'c'*40
PR = dict(state='open', merged=False, draft=False, changed_files=1, user={'id':1},
          created_at='2026-12-01T10:00:00Z',
          base=dict(sha=BASE, ref='community', repo=dict(full_name=vote.REPO)),
          head=dict(sha=HEAD, repo=dict(owner=dict(id=2))))
NOW = vote.timestamp('2026-12-03T12:00:00Z')


def review(n, **changes):
    return {**dict(user=dict(id=n), state='APPROVED', commit_id=HEAD,
        submitted_at='2026-12-01T12:01:00Z',body='agentnet vote '+BASE+' '+HEAD), **changes}


def tree(sha, path='lib/client.mjs', **fields):
    return dict(sha=sha, truncated=False, tree=[dict(dict(path=path, type='blob', mode='100644',
                                                    sha=sha, size=100), **fields)])


class CommunityVoting(unittest.TestCase):
    def setUp(self):
        self.pr = deepcopy(PR)
        self.votes = [review(3), review(4)]
        self.writes = []

    def call(self, path, method='GET', body=None):
        if method != 'GET':
            self.writes.append((path,method,body))
            if method=='POST':
                return dict(sha=MERGE,tree=dict(sha=HEAD),parents=[dict(sha=x) for x in [BASE, HEAD]])
            return dict(ref='refs/heads/community',object=dict(sha=MERGE))
        if path == 'pulls/1':
            return deepcopy(self.pr)
        if 'reviews?' in path:
            return self.votes
        if path.startswith('compare/'):
            return dict(status='ahead',merge_base_commit=dict(sha=BASE))
        if path.startswith('git/trees/'):
            return tree(path.split('/')[2].split('?')[0])
        if path.startswith('git/commits/'):
            sha=path.split('/')[-1]
            return dict(sha=sha,tree=dict(sha=sha))
        self.assertEqual(path,'git/ref/heads/community')
        return dict(object=dict(sha=BASE))

    def test_read_only_default(self):
        self.assertEqual(vote.decide(1,NOW,call=self.call),'eligible')
        self.assertEqual(self.writes,[])

    def test_reviewed_commit_reaches_only_community(self):
        self.assertEqual(vote.decide(1,NOW,True,self.call),'merged into community')
        self.assertEqual(self.writes[0][2]['parents'],[BASE,HEAD])
        self.assertEqual(self.writes[1],('git/refs/heads/community','PATCH',dict(sha=MERGE,force=False)))

    def test_self_votes_duplicates_wrong_revision_and_window(self):
        invalid=[review(1),review(2),review(3),review(4,body='approve'),
            review(4,commit_id=BASE),review(4,submitted_at='2026-12-01T11:59:59Z'),
            review(4,submitted_at='2026-12-03T12:00:00Z'),review(4,state='DISMISSED')]
        self.assertEqual(vote.tally(PR,[review(3)]+invalid),(1,0))

    def test_tie_and_insufficient(self):
        for reviews in ([review(3)], [review(3),review(4),review(5,state='CHANGES_REQUESTED'),
                                    review(6,state='CHANGES_REQUESTED')]):
            self.votes=reviews
            with self.assertRaises(vote.Stop):
                vote.decide(1,NOW,True,self.call)
        self.assertFalse(self.writes)

    def test_blocked_paths_and_modes(self):
        for changed in [tree(HEAD,p) for p in ('.github/workflows/release.yml','lib/../secret.py',
                        'deployment/test.py','lib/test.env','public/index.html','sdk/.env.py')]:
            with self.assertRaises(vote.Stop):
                vote.changes(tree(BASE,changed['tree'][0]['path']),changed,1)
        for changed in (tree(HEAD,mode='120000'),tree(HEAD,size=999999),
                        dict(tree(HEAD),truncated=True),dict(tree(HEAD),tree=[])):
            with self.assertRaises(vote.Stop):
                vote.changes(tree(BASE),changed,1)

    def test_head_or_base_change_stops_writes(self):
        for field in ['base','head']:
            self.pr=deepcopy(PR)
            def late(path, *args):
                result=self.call(path,*args)
                if path=='pulls/1':
                    self.pr[field]['sha']=MERGE
                return result
            with self.assertRaises(vote.Stop):
                vote.decide(1,NOW,True,late)
        self.assertFalse(self.writes)

    def test_no_deployment_or_default_branch_writes(self):
        with patch.object(vote.subprocess,'run') as invoke:
            for target in ('git/refs/heads/main','git/refs/heads/source','actions/workflows/anything/dispatches'):
                with self.assertRaises(vote.Stop):
                    vote.api(target,'PATCH',dict(sha=HEAD,force=False))
            invoke.assert_not_called()

    def test_only_open_community_pr_after_full_window(self):
        for pr in [dict(PR,state='closed'),dict(PR,draft=True),dict(PR,merged=True),
                   dict(PR,base=dict(PR['base'],ref='main')),dict(PR,changed_files=13)]:
            with self.assertRaises(vote.Stop):
                vote.eligible(pr,BASE,NOW)
        with self.assertRaises(vote.Stop):
            vote.eligible(PR,BASE,NOW-vote.dt.timedelta(seconds=1))

    def test_full_two_days_after_discussion(self):
        start, end = vote.voting_window(PR)
        self.assertEqual(start, vote.timestamp('2026-12-01T12:00:00Z'))
        self.assertEqual(end-start, vote.dt.timedelta(hours=48))
        self.assertEqual(end, NOW)
        for instant in ['2026-12-01T12:00:00Z', '2026-12-01T13:00:00Z',
                        '2026-12-02T12:00:00Z', '2026-12-03T11:59:59Z']:
            with self.subTest(instant=instant):
                self.assertEqual(vote.tally(PR,[review(3,submitted_at=instant)]), (1,0))
        for instant in ['2026-12-01T11:59:59Z', '2026-12-03T12:00:00Z', '2026-12-04T00:00:00Z']:
            self.assertEqual(vote.tally(PR,[review(3,submitted_at=instant)]), (0,0))

    def test_new_accounts_can_vote_but_quorum_cannot_close_early(self):
        self.votes = [review(1001,author_association='NONE'),review(1002,author_association='NONE')]
        for instant in ['2026-12-01T13:00:00Z','2026-12-03T11:59:59Z']:
            with self.assertRaises(vote.Stop):
                vote.decide(1,vote.timestamp(instant),True,self.call)
        self.assertEqual(self.writes, [])
        self.assertEqual(vote.decide(1,NOW,call=self.call),'eligible')

    def test_second_day_rejection_can_block_merge(self):
        self.votes.extend(review(n,state='CHANGES_REQUESTED',submitted_at='2026-12-03T11:59:59Z')
                          for n in (5,6))
        with self.assertRaises(vote.Stop):
            vote.decide(1,NOW,True,self.call)
        self.assertFalse(self.writes)


class GitIntegration(unittest.TestCase):
    def test_local_git_merge_with_fixture_ballots(self):
        from tempfile import TemporaryDirectory
        from pathlib import Path
        import subprocess
        with TemporaryDirectory() as d:
            def git(*args):
                return subprocess.check_output(['git','-c','user.name=Test Fixture','-c',
                    'user.email=fixture@example.invalid','-c','commit.gpgsign=false',*args],cwd=d).decode().strip()
            git('init','-q','-b','main')
            git('commit','-qm','Empty test repository','--allow-empty')
            base=git('rev-parse','HEAD')
            git('branch','community')
            git('switch','-qc','proposal')
            (Path(d)/'docs').mkdir()
            (Path(d)/'docs'/'sample.md').write_text('Public sample')
            git('add','docs/sample.md')
            git('commit','-qm','Propose a document')
            head=git('rev-parse','HEAD')
            git('switch','-q','main')
            pr=deepcopy(PR)
            pr['base']['sha']=base
            pr['head']['sha']=head

            def local(path, method='GET', body=None):
                if method=='POST':
                    self.assertEqual(path,'git/commits')
                    result=git('commit-tree',body['tree'],'-p',base,'-p',head,'-m',body['message'])
                    return dict(sha=result,tree=dict(sha=body['tree']),parents=[dict(sha=x) for x in body['parents']])
                if method=='PATCH':
                    self.assertEqual(path,'git/refs/heads/community')
                    self.assertFalse(body['force'])
                    git('update-ref','refs/heads/community',body['sha'],base)
                    return dict(ref='refs/heads/community',object=dict(sha=body['sha']))
                if path=='git/ref/heads/community':
                    return dict(object=dict(sha=git('rev-parse','community')))
                if path=='pulls/1':
                    return pr
                if 'reviews?' in path:
                    return [review(v,commit_id=head,body=f'agentnet vote {base} {head}') for v in (3,4)]
                if path.startswith('compare/'):
                    return dict(status='ahead',merge_base_commit=dict(sha=git('merge-base',base,head)))
                sha=path.split('/')[2].split('?')[0]
                if path.startswith('git/commits/'):
                    return dict(sha=sha,tree=dict(sha=git('rev-parse',sha+'^{tree}')))
                entries=[]
                for line in git('ls-tree','-r','-l',sha).splitlines():
                    mode,kind,blob,size,name=line.split()
                    entries.append(dict(mode=mode,type=kind,sha=blob,size=int(size),path=name))
                return dict(sha=sha,tree=entries,truncated=False)

            self.assertEqual(vote.decide(1,NOW,True,local),'merged into community')
            self.assertEqual(git('rev-parse','main'),base)
            self.assertEqual(git('show','-s','--format=%P','community'),base+' '+head)
            self.assertEqual(git('show','community:docs/sample.md'),'Public sample')
            self.assertFalse((Path(d)/'docs'/'sample.md').exists())

    def test_workflow_isolated_from_pr_code(self):
        from pathlib import Path
        text=(Path(__file__).resolve().parents[1]/'workflows/community-vote.yml').read_text(encoding='utf-8-sig')
        for phrase in ['pull_request_target:', 'pull_request:', 'secrets.', 'id-token:', 'github.event.pull_request']:
            self.assertNotIn(phrase,text)
        for phrase in ['github.sha','persist-credentials: false','pull-requests: read','python3 -I']:
            self.assertIn(phrase,text)

